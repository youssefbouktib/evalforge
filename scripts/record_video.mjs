// Records a captioned demo video of the real app (live model calls, nothing scripted on the AI side).
// Drives a headless Edge/Chrome over the DevTools Protocol, captures screenshots in a loop, pauses the recording
// while the models work (so the video has no dead time), then joins the frames with ffmpeg.
// Adapted from the author's Medina Mysteries recorder.
// Needs: the backend running with the built frontend (python backend/run.py), ffmpeg on PATH (or FFMPEG=...).
//   node scripts/record_video.mjs [http://127.0.0.1:8077] [docs/video/evalforge-demo.mp4]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const URL_ = process.argv[2] || "http://127.0.0.1:8077";
const OUT = resolve(process.argv[3] || join("docs", "video", "evalforge-demo.mp4"));
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const LIVE_DOMAIN = process.env.LIVE_DOMAIN || "SQL query performance tuning";
const W = 1280, H = 800;
mkdirSync(dirname(OUT), { recursive: true });
const work = mkdtempSync(join(process.env.VIDEO_TMP || tmpdir(), "evalforge-video-"));
const framesDir = join(work, "frames");
mkdirSync(framesDir);

const browserPath = [process.env.BROWSER, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p));
if (!browserPath) throw new Error("No Edge/Chrome found; set BROWSER=/path/to/chrome");
const port = Number(process.env.CDP_PORT || 9335);
const browser = spawn(browserPath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, "profile")}`,
  "--no-first-run", "--disable-gpu", "--hide-scrollbars", `--window-size=${W},${H}`, "about:blank"], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let targets;
for (let i = 0; i < 60; i++) {
  try { targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (targets.length) break; } catch {}
  await sleep(250);
}
const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
const cdp = (method, params = {}) => new Promise((res, rej) => {
  const i = ++id;
  pending.set(i, (msg) => (msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)));
  ws.send(JSON.stringify({ id: i, method, params }));
});

// ---- recording: screenshots in a loop; video time only advances while recording ----
const frames = [];
let recording = false, videoT = 0, lastResume = 0, frameNo = 0, capturing = false;
const now = () => performance.now() / 1000;
const vt = () => videoT + (recording ? now() - lastResume : 0);
const rec = { on() { if (!recording) { recording = true; lastResume = now(); } },
              off() { if (recording) { videoT += now() - lastResume; recording = false; } } };
const captureLoop = async () => {
  capturing = true;
  while (capturing) {
    if (!recording) { await sleep(40); continue; }
    const t = vt();
    try {
      const { data } = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 88 });
      if (!recording) continue;
      const file = join(framesDir, `${String(++frameNo).padStart(6, "0")}.jpg`);
      writeFileSync(file, Buffer.from(data, "base64"));
      frames.push({ file, t });
    } catch { await sleep(50); }
  }
};

const evaluate = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${expr.slice(0, 80)}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
  return r.result.value;
};
const waitFor = async (expr, ms = 15000) => {
  // the expression may be a Promise: await it, or a pending fetch would count as true
  for (let t = 0; t < ms; t += 1000) { if (await evaluate(`(async () => !!(await (${expr})))()`)) return true; await sleep(1000); }
  throw new Error(`timeout waiting for ${expr}`);
};
const click = async (sel, text) => {
  const ok = await evaluate(`(() => { const els=[...document.querySelectorAll(${JSON.stringify(sel)})];
    const el = ${text ? `els.find(e => e.textContent.includes(${JSON.stringify(text)}))` : "els[0]"};
    if (!el) return false; el.click(); return true; })()`);
  if (!ok) throw new Error(`nothing to click: ${sel} ${text ?? ""}`);
};
const setValue = (sel, value) => evaluate(`(() => { const el=document.querySelector(${JSON.stringify(sel)});
  const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set; set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
const typeSlowly = async (sel, text, cps = 30) => {
  for (let i = 1; i <= text.length; i += 2) { await setValue(sel, text.slice(0, i)); await sleep(2000 / cps); }
  await setValue(sel, text);
};
const scrollTo = (expr, block = "start") => evaluate(`(() => { const el=${expr}; if (!el) return false;
  const y = el.getBoundingClientRect().top + window.scrollY - ${block === "start" ? 70 : "window.innerHeight/2 + el.offsetHeight/2"};
  window.scrollTo({ top: y, behavior: 'smooth' }); return true; })()`);
const cardEl = (title) => `[...document.querySelectorAll('.block')].find(c => c.querySelector('h2')?.textContent.includes(${JSON.stringify(title)}))`;
const hold = (s) => sleep(s * 1000);

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
  window.__cap = (html) => {
    let el = document.getElementById('__cap');
    if (!el) { el = document.createElement('div'); el.id='__cap'; document.documentElement.appendChild(el);
      Object.assign(el.style, { position:'fixed', left:'calc(50% + 136px)', bottom:'22px', transform:'translateX(-50%)',
        zIndex:2147483647, width:'max-content', maxWidth:'860px', padding:'11px 20px', borderRadius:'10px',
        background:'rgba(5,10,24,.94)', color:'#e8eeff', font:'500 19px/1.45 "Instrument Sans Variable", system-ui, sans-serif',
        textAlign:'center', boxShadow:'0 8px 30px rgba(0,0,0,.5)', border:'1px solid #26325a', borderLeft:'3px solid #7ae7ff',
        transition:'opacity .35s', pointerEvents:'none' }); }
    if (!html) { el.style.opacity = 0; return; }
    el.innerHTML = html; el.style.opacity = 1;
  };
  window.__card = (html) => {
    let el = document.getElementById('__card');
    if (!el) { el = document.createElement('div'); el.id='__card'; document.documentElement.appendChild(el);
      Object.assign(el.style, { position:'fixed', inset:0, zIndex:2147483646, display:'flex', flexDirection:'column',
        alignItems:'center', justifyContent:'center', gap:'16px', background:'radial-gradient(900px 500px at 50% 35%, #1a2a6b, #0a1124 70%)',
        color:'#e8eeff', font:'400 23px/1.5 "Instrument Sans Variable", system-ui, sans-serif', textAlign:'center', padding:'70px',
        transition:'opacity .5s' }); }
    if (!html) { el.style.opacity = 0; setTimeout(() => el.remove(), 600); return; }
    el.innerHTML = html; el.style.opacity = 1;
  };` });
const caption = (html) => evaluate(`window.__cap(${JSON.stringify(html)}), true`);
const card = (html) => evaluate(`window.__card(${JSON.stringify(html)}), true`);
const LOGO = `<svg width="72" height="72" viewBox="0 0 32 32"><defs><linearGradient id="lg" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#3b5bff"/><stop offset="1" stop-color="#7ae7ff"/></linearGradient></defs><circle cx="16" cy="16" r="14.5" fill="none" stroke="url(#lg)" stroke-width="1.4"/><path d="M8 21 L13 14 L17 18 L24 9" fill="none" stroke="#e8eeff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="24" cy="9" r="2.4" fill="#7ae7ff"/></svg>`;

const started = Date.now();
let liveId = null;
try {
  const runs = await (await fetch(`${URL_}/api/runs`)).json();
  const sample = runs.find((r) => r.is_sample);
  if (!sample) throw new Error("no sample run in the app");
  if (runs.some((r) => !["done", "failed"].includes(r.status))) throw new Error("a run is already in progress");

  await cdp("Page.navigate", { url: URL_ + "/" });
  await waitFor("document.querySelector('.forge')");
  await sleep(800);
  const loop = captureLoop();
  rec.on();

  // 1. Title and problem
  await card(`${LOGO}<div style="font:600 64px/1.1 'Unbounded Variable', system-ui;letter-spacing:-.03em">EvalForge</div>
    <div style="font-size:27px;color:#8f9bc4;font-family:'Unbounded Variable';font-weight:300">Which AI model is best at your problems?</div>`);
  await hold(4);
  await card(`<div style="font-size:26px;max-width:900px">Public leaderboards measure general skills, not your domain.</div>
    <div style="font-size:22px;max-width:900px;color:#bbb">AI labs pay experts to write hard questions, rubrics and grade every answer.<br>
    EvalForge automates that loop with four agents, and keeps a human in charge of the two things that can go wrong:<br>
    <b style="color:#7ae7ff;font-weight:600">Is the task right? Is the grader right?</b></div>`);
  await hold(7.5);
  await card(null);
  await hold(0.6);

  // 2. Start a real run
  await caption("Type any domain. Here: a real run on the Groq free tier, nothing pre-recorded.");
  await typeSlowly("#domain", LIVE_DOMAIN);
  await hold(0.8);
  await evaluate(`(() => { const r=document.querySelector('#ntasks');
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(r,'4');
    r.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
  await hold(0.8);
  await caption("Three open-weight models under test. The Judge (gpt-oss-120b) is never one of them.");
  await typeSlowly("#notes", "Use concrete query plans, row counts and index definitions.", 40);
  await hold(2.2);
  await click(".launch .ion-btn");
  await waitFor("document.querySelector('.circuit.live')", 15000);
  await caption("① The Designer agent writes tasks, reference answers and grading rubrics…");
  await hold(4);
  liveId = await evaluate("location.hash.slice(1)");
  await caption("This takes a few minutes on the free tier. Meanwhile, a finished run:");
  await hold(3);

  // 3. The sample run
  await caption(null);
  await click(".log button", "Sample run");
  await waitFor("document.querySelector('.verdict')");
  await hold(1);
  await caption("8 port-terminal tasks · 3 models · 24 answers graded. The Analyst agent's recommendation:");
  await hold(5.5);
  await scrollTo(cardEl("Leaderboard"));
  await hold(1.2);
  await caption("Scores are added up in code from the Judge's per-criterion verdicts: every point is traceable.");
  await evaluate(`document.querySelector('.ro-row')?.dispatchEvent(new MouseEvent('mouseover', {bubbles:true})), true`);
  await hold(5);
  await evaluate(`document.querySelector('.ro-row')?.dispatchEvent(new MouseEvent('mouseout', {bubbles:true})), true`);
  await scrollTo(cardEl("Score by skill"));
  await caption("By skill: Qwen is perfect at calculation and diagnosis, but scores 0% on planning.");
  await hold(5.5);
  await caption("The Judge also labels each answer's main weakness: factual error, flawed logic, incomplete…");
  await hold(4.5);
  await scrollTo(cardEl("Benchmark quality flags"));
  await caption("And it checks the exam itself: tasks that every model aces or fails get flagged.");
  await hold(4);

  // 4. Task 1: a rubric that is too narrow
  await scrollTo(cardEl("Tasks, answers and grades"));
  await caption("Task 1, as the Designer wrote it, with the reference answer only the Judge sees.");
  await hold(5);
  await scrollTo("document.querySelector('.answer')");
  await caption("gpt-oss-20b's answer. The Judge checks each rubric point and quotes the evidence.");
  await hold(5.5);
  await scrollTo("document.querySelector('.rubric li.bad')", "center");
  await caption("It lost 2 points for proposing <i>yard dwell time</i> instead of <i>truck arrival rate</i>.<br>A terminal manager would accept that. The rubric is too narrow.");
  await hold(6.5);
  await click(".answer .ghost-btn", "Grade it yourself");
  await hold(1);
  await caption("So I grade it myself, criterion by criterion…");
  await evaluate(`(() => { const li=document.querySelector('.rubric li.bad'); li.querySelector('.mine input').click(); return true; })()`);
  await hold(2.5);
  await click(".answer .ion-btn", "Save my grade");
  await waitFor("document.querySelector('.tag.warn')");
  await hold(1.5);
  await scrollTo(cardEl("Can you trust the Judge"));
  await caption("…and EvalForge measures how far the Judge can be trusted: agreement and Cohen's κ.");
  await hold(5.5);
  await scrollTo("document.querySelector('.review')", "center");
  await caption("The task itself needs fixing: I note why and exclude it from every score.");
  await typeSlowly(".review input", "Rubric too narrow: yard dwell time is a valid indicator too.", 40);
  await hold(0.8);
  await click(".review .ghost-btn", "Exclude");
  await waitFor("document.querySelector('.task.excluded')");
  await hold(1.2);
  await scrollTo(cardEl("Leaderboard"));
  await caption("The leaderboard updates. The curated benchmark exports as JSONL for any eval harness.");
  await hold(5.5);

  // 5. Back to the live run
  rec.off();
  await caption(null);
  await waitFor(`fetch('/api/runs/${liveId}').then(r => r.json()).then(r => ['done','failed'].includes(r.status))`, 900000);
  await click(".log button", LIVE_DOMAIN);
  await waitFor("document.querySelector('.ro-row') || document.querySelector('.alert')", 20000);
  await sleep(1200);
  rec.on();
  await caption(`Back to the live run on ${LIVE_DOMAIN}: written, answered, graded and reported by the agents.`);
  await hold(6);
  await scrollTo(cardEl("Leaderboard"));
  await hold(4.5);
  await caption(null);

  // 6. Outro
  await card(`${LOGO}<div style="font:600 48px/1.1 'Unbounded Variable', system-ui;letter-spacing:-.03em">EvalForge</div>
    <div style="font-size:20px;max-width:860px">Designer · Candidates · Judge · Analyst — open-weight models on Groq's free tier<br>
    scores computed in code · candidates never swapped on rate limits · prompt-injection-safe Judge<br>
    human review of tasks and grades · JSONL export</div>
    <div style="font-size:18px;color:#8f9bc4">Flask, SQLite, React, TypeScript</div>
    <div style="font-size:16px;opacity:.6">by Youssef Bouktib · Zyrelyx Global AI Hackathon 2026</div>`);
  await hold(7);
  rec.off();
  capturing = false;
  await loop;
} finally {
  ws.close();
  browser.kill();
}

// ---- join the frames: each frame lasts until the next one ----
if (frames.length < 2) throw new Error("no frames captured");
const total = videoT;
const lines = [];
for (let i = 0; i < frames.length; i++) {
  const d = Math.max(0.001, (i + 1 < frames.length ? frames[i + 1].t : total) - frames[i].t);
  lines.push(`file '${frames[i].file.replace(/\\/g, "/")}'`, `duration ${d.toFixed(4)}`);
}
lines.push(`file '${frames.at(-1).file.replace(/\\/g, "/")}'`);
const list = join(work, "frames.txt");
writeFileSync(list, lines.join("\n"));
console.log(`${frames.length} frames, ${total.toFixed(1)} s of video (session took ${((Date.now() - started) / 60000).toFixed(1)} min)`);
const ff = spawnSync(FFMPEG, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
  "-vf", `fps=30,scale=${W}:${H}:flags=lanczos,format=yuv420p`, "-c:v", "libx264", "-preset", "slow", "-crf", "20",
  "-movflags", "+faststart", OUT], { stdio: "inherit" });
if (ff.status !== 0) throw new Error(`ffmpeg failed (${ff.status}); frames kept in ${work}`);
rmSync(work, { recursive: true, force: true });
console.log("saved", OUT);
