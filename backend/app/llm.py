"""LLM providers behind one small interface (adapted from Medina Mysteries).

Every provider implements ``chat(messages, *, model, json_mode, purpose, context, temperature, max_tokens,
allow_fallback)`` and returns (text, model_that_answered).

``allow_fallback`` matters here: a candidate model under test must NEVER be silently replaced by another model on a
rate limit, or its score would belong to someone else. Candidates wait for their own quota instead.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Protocol

from .config import Settings

Message = dict[str, str]
log = logging.getLogger("evalforge.llm")


class LLMError(RuntimeError):
    pass


class Provider(Protocol):
    name: str

    def chat(self, messages: list[Message], *, model: str, json_mode: bool = False, purpose: str = "",
             context: dict | None = None, temperature: float = 0.2, max_tokens: int = 1500,
             allow_fallback: bool = False) -> tuple[str, str]: ...


LONG_LIMIT_S = 120.0   # a 429 that resets later than this (daily quota) puts the model on cooldown


class EmptyReply(Exception):
    pass


class RateLimited(Exception):
    def __init__(self, retry_after: float):
        super().__init__(f"rate limited, retry after {retry_after:.1f}s")
        self.retry_after = retry_after


class OpenAICompatibleProvider:
    """Any OpenAI-compatible /chat/completions endpoint (Groq, OpenRouter, ...)."""

    def __init__(self, settings: Settings):
        self.name = settings.provider
        self.settings = settings
        self._cooldown: dict[str, float] = {}
        self._lock = threading.Lock()

    def chat(self, messages, *, model, json_mode=False, purpose="", context=None, temperature=0.2,
             max_tokens=1500, allow_fallback=False):
        chain = [model]
        if allow_fallback:
            # Never borrow a candidate's quota: it would starve the model being measured.
            chain += [m for m in self.settings.fallback_models
                      if m != model and m not in self.settings.candidate_models]
            now = time.monotonic()
            with self._lock:
                cooling = {m for m in chain if self._cooldown.get(m, 0) > now}
            if cooling and len(cooling) < len(chain):
                chain = [m for m in chain if m not in cooling]
        # Without fallback a model gets several waits for its own per-minute quota to reset.
        rounds = 4
        limited, empty, waits = [], [], []
        for rnd in range(rounds):
            waits.clear()
            for m in chain:
                try:
                    return self._call(m, messages, json_mode=json_mode, temperature=temperature,
                                      max_tokens=max_tokens), m
                except RateLimited as e:
                    limited.append(m)
                    waits.append(e.retry_after)
                    if e.retry_after > LONG_LIMIT_S:
                        with self._lock:
                            self._cooldown[m] = time.monotonic() + e.retry_after
                except EmptyReply:
                    empty.append(m)
            if not waits:
                break
            if min(waits) > self.settings.max_rate_limit_wait_s and rnd > 0:
                break
            if rnd < rounds - 1:
                time.sleep(min(max(min(waits), 1.0), self.settings.max_rate_limit_wait_s))
        if not limited:
            raise LLMError(f"empty reply from {', '.join(dict.fromkeys(empty))}")
        raise LLMError(f"HTTP 429: rate limit reached on {', '.join(dict.fromkeys(limited))}")

    def _call(self, model: str, messages, *, json_mode: bool, temperature: float, max_tokens: int) -> str:
        body: dict[str, Any] = {"model": model, "messages": messages, "temperature": temperature,
                                "max_tokens": max_tokens}
        if "gpt-oss" in model:
            # Reasoning tokens count toward max_tokens: keep thinking short and leave room for the answer.
            body["reasoning_effort"] = "low"
            body["max_tokens"] = max_tokens + 1000
        elif "qwen3" in model and self.name == "groq":
            # Groq's free tier caps Qwen at 1,000 OUTPUT tokens per minute; its hidden thinking alone exceeds that,
            # and the request is then refused outright ("Request too large"). Thinking is turned off for it.
            body["reasoning_effort"] = "none"
            body["max_tokens"] = min(max_tokens, 900)
        elif "allam" in model:
            body["max_tokens"] = min(max_tokens, 1200)   # 4K context window
        if json_mode and self.settings.json_mode:
            body["response_format"] = {"type": "json_object"}
        # The provider's firewall rejects the default Python-urllib User-Agent.
        headers = {"Content-Type": "application/json", "User-Agent": "evalforge/0.1"}
        if self.settings.api_key:
            headers["Authorization"] = f"Bearer {self.settings.api_key}"
        url = f"{self.settings.base_url}/chat/completions"
        data = json.dumps(body).encode("utf-8")

        for attempt in range(3):
            req = urllib.request.Request(url, data=data, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=self.settings.timeout_s) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                choice = payload["choices"][0]
                raw = choice["message"].get("content") or ""
                content = _THINK_BLOCK.sub("", raw).split("<think>", 1)[0].strip()
                if not content:
                    log.warning("empty reply from %s (finish_reason=%s)", model, choice.get("finish_reason"))
                    raise EmptyReply(model)
                return content
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    text = e.read().decode("utf-8", "replace")[:500]
                    if "request too large" in text.lower():
                        # The request alone exceeds a per-minute cap: waiting cannot help.
                        raise LLMError(f"HTTP 429 request too large for {model}'s free-tier limit: {text[:200]}") from e
                    raise RateLimited(_retry_after(e.headers, text)) from e
                if e.code == 400 and "response_format" in body:
                    detail = e.read().decode("utf-8", "replace")[:300]
                    if "json" in detail.lower() and attempt < 2:
                        # Groq rejects a reply that is not valid JSON in JSON mode: ask again without the mode
                        # (chat_json still parses and validates strictly).
                        log.warning("JSON mode failed on %s, retrying without it", model)
                        del body["response_format"]
                        data = json.dumps(body).encode("utf-8")
                        continue
                    raise LLMError(f"HTTP 400 ({model}): {detail}") from e
                if e.code in (500, 502, 503) and attempt < 2:
                    time.sleep(2.0 * (attempt + 1))
                    continue
                detail = e.read().decode("utf-8", "replace")[:300]
                raise LLMError(f"HTTP {e.code} ({model}): {detail}") from e
            except (urllib.error.URLError, TimeoutError, KeyError, json.JSONDecodeError) as e:
                if attempt < 2:
                    time.sleep(1.0)
                    continue
                raise LLMError(f"request failed ({model}): {e}") from e
        raise LLMError("unreachable")


_THINK_BLOCK = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_DURATION = re.compile(r"^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$")
_TRY_AGAIN = re.compile(r"try again in ([0-9hms.]+)", re.IGNORECASE)


def _duration(val: str) -> float | None:
    """'7.66s', '1m2s', '1h10m33.6s', '915ms' or a bare number of seconds -> seconds."""
    val = (val or "").strip()
    if not val:
        return None
    try:
        return float(val)
    except ValueError:
        m = _DURATION.match(val)
        if not m or not any(m.groups()):
            return None
        h, mi, s, ms = (float(g) if g else 0.0 for g in m.groups())
        return h * 3600 + mi * 60 + s + ms / 1000


def _retry_after(headers, body: str = "") -> float:
    m = _TRY_AGAIN.search(body or "")
    if m and (d := _duration(m.group(1).rstrip("."))) is not None:
        return d
    for name in ("retry-after", "x-ratelimit-reset-tokens", "x-ratelimit-reset-requests"):
        d = _duration((headers.get(name) if headers else None) or "")
        if d is not None:
            return d
    return 5.0


class ScriptedProvider:
    """Test helper: answers with a function of (messages, purpose, context, model)."""

    def __init__(self, fn: Callable[[list[Message], str, dict, str], str]):
        self.name = "scripted"
        self.calls: list[dict] = []
        self._fn = fn
        self._lock = threading.Lock()

    def chat(self, messages, *, model, json_mode=False, purpose="", context=None, temperature=0.2,
             max_tokens=1500, allow_fallback=False):
        with self._lock:
            self.calls.append({"purpose": purpose, "model": model, "messages": messages, "context": context or {}})
        return self._fn(messages, purpose, context or {}, model), model


_JSON_BLOCK = re.compile(r"\{.*\}", re.DOTALL)


def parse_json_object(text: str) -> dict:
    """Accept a bare JSON object or one wrapped in prose / ```json fences."""
    text = (text or "").strip()
    try:
        obj = json.loads(text)
    except json.JSONDecodeError:
        m = _JSON_BLOCK.search(text)
        if not m:
            raise ValueError("no JSON object found")
        obj = json.loads(m.group(0))
    if not isinstance(obj, dict):
        raise ValueError("JSON is not an object")
    return obj


def chat_json(provider: Provider, messages: list[Message], *, model: str, purpose: str,
              context: dict | None = None, validate: Callable[[dict], Any] | None = None,
              max_tokens: int = 1500, allow_fallback: bool = False) -> tuple[Any, str]:
    """Ask for a JSON object; on a parse or validation failure retry once with a corrective message.

    Returns (validated object, model that answered). Raises ValueError if both attempts fail.
    """
    last_err = ""
    msgs = list(messages)
    for _attempt in (1, 2):
        raw, used = provider.chat(msgs, model=model, json_mode=True, purpose=purpose, context=context,
                                  temperature=0.1, max_tokens=max_tokens, allow_fallback=allow_fallback)
        try:
            obj = parse_json_object(raw)
            return (validate(obj) if validate else obj), used
        except (ValueError, KeyError, TypeError) as e:
            last_err = str(e)
            msgs = msgs + [
                {"role": "assistant", "content": raw[:3000]},
                {"role": "user", "content": f"That was not valid ({last_err}). Reply with ONLY one valid JSON "
                                            "object matching the requested schema."},
            ]
    raise ValueError(f"invalid JSON after retry: {last_err}")


def make_provider(settings: Settings) -> Provider:
    if settings.provider == "mock":
        from .mock_provider import MockProvider
        return MockProvider()
    if not settings.api_key:
        raise LLMError(f"LLM_PROVIDER={settings.provider} needs LLM_API_KEY in .env (or use LLM_PROVIDER=mock).")
    if not settings.base_url:
        raise LLMError("LLM_PROVIDER=openai_compatible needs LLM_BASE_URL.")
    return OpenAICompatibleProvider(settings)
