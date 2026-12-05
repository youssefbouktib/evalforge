"""Runtime configuration, read from environment variables (see .env.example)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = Path(os.getenv("EVALFORGE_DATA_DIR") or ROOT / "backend" / "data")

PROVIDER_DEFAULTS = {
    "groq": "https://api.groq.com/openai/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "openai_compatible": "",
    "mock": "",
}

# Groq free tier, checked 2026-12-03. The judge must not be one of the candidates.
GROQ_DEFAULTS = {
    "designer_model": "openai/gpt-oss-120b",
    "judge_model": "openai/gpt-oss-120b",
    "analyst_model": "openai/gpt-oss-120b",
    "candidate_models": "openai/gpt-oss-20b,qwen/qwen3.8-27b,allam-2-7b",
    # Only the designer and the analyst may switch model on a 429: their output is not being measured.
    "fallback_models": "openai/gpt-oss-120b,qwen/qwen3.8-27b",
}


def _list(val: str) -> tuple[str, ...]:
    return tuple(m.strip() for m in val.split(",") if m.strip())


@dataclass
class Settings:
    provider: str = "mock"
    base_url: str = ""
    api_key: str = ""
    designer_model: str = "mock-designer"
    judge_model: str = "mock-judge"
    analyst_model: str = "mock-analyst"
    candidate_models: tuple[str, ...] = ("mock-strong", "mock-weak")
    fallback_models: tuple[str, ...] = ()
    json_mode: bool = True
    timeout_s: float = 90.0
    max_rate_limit_wait_s: float = 65.0
    max_tasks: int = 20
    step_mode: bool = False     # RUN_MODE=step: the page advances runs (hosts without background threads)
    load_sample: bool = False   # True when read from the environment (the app); tests start empty
    db_path: Path = field(default_factory=lambda: DATA_DIR / "evalforge.db")

    @classmethod
    def from_env(cls) -> "Settings":
        provider = os.getenv("LLM_PROVIDER", "mock").strip().lower()
        if provider not in PROVIDER_DEFAULTS:
            raise ValueError(f"Unknown LLM_PROVIDER '{provider}'. Use one of: {', '.join(PROVIDER_DEFAULTS)}")
        if provider == "mock":
            base = cls()
        else:
            d = GROQ_DEFAULTS if provider == "groq" else {}
            base = cls(
                provider=provider,
                designer_model=os.getenv("DESIGNER_MODEL") or d.get("designer_model", ""),
                judge_model=os.getenv("JUDGE_MODEL") or d.get("judge_model", ""),
                analyst_model=os.getenv("ANALYST_MODEL") or d.get("analyst_model", ""),
                candidate_models=_list(os.getenv("CANDIDATE_MODELS") or d.get("candidate_models", "")),
                fallback_models=_list(os.getenv("LLM_FALLBACK_MODELS")
                                      if os.getenv("LLM_FALLBACK_MODELS") is not None
                                      else d.get("fallback_models", "")),
            )
        base.provider = provider
        base.base_url = (os.getenv("LLM_BASE_URL") or PROVIDER_DEFAULTS[provider]).rstrip("/")
        base.api_key = os.getenv("LLM_API_KEY", "")
        base.json_mode = os.getenv("LLM_JSON_MODE", "true").strip().lower() in {"1", "true", "yes", "on"}
        base.timeout_s = float(os.getenv("LLM_TIMEOUT", "90"))
        base.max_rate_limit_wait_s = float(os.getenv("LLM_MAX_RATE_LIMIT_WAIT", "65"))
        base.max_tasks = int(os.getenv("MAX_TASKS", "20"))
        base.step_mode = os.getenv("RUN_MODE", "thread").strip().lower() == "step"
        base.load_sample = os.getenv("LOAD_SAMPLE", "true").strip().lower() in {"1", "true", "yes", "on"}
        if os.getenv("EVALFORGE_DB"):
            base.db_path = Path(os.environ["EVALFORGE_DB"])
        return base
