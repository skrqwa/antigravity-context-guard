#!/usr/bin/env node
/**
 * Antigravity Context Guard Hook (PreInvocation + PostInvocation)
 * - Zero extra model tokens / turns.
 * - Reads latest PLANNER_RESPONSE token usage from transcriptPath.
 * - PostInvocation: reminds on every turn once usage >= 65% (upgrades to redline at >= 80%)
 *   with visual bar + native desktop notification & sound.
 * - PreInvocation: 80% one-shot soft brake (zero-token terminate) + copies `/compact` to clipboard;
 *   resending once bypasses the brake in the same compaction cycle, and `/compact` re-arms automatically.
 * - CLI non-interactive runs (`antigravity-cli`) skip soft brake/clipboard/toast and use plain `systemMessage`.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

function parseThresholds() {
  const raw = process.env.CONTEXT_GUARD_THRESHOLDS;
  if (raw) {
    const parsed = raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0 && n <= 1)
      .sort((a, b) => a - b);
    if (parsed.length) return parsed;
  }
  return [0.65, 0.80];
}

function isFlagEnabled(envVal, defaultVal) {
  if (envVal === undefined || envVal === '') return defaultVal;
  return !/^(0|false|off|no)$/i.test(String(envVal).trim());
}

function resolveBrakeThreshold(thresholds) {
  const raw = Number(process.env.CONTEXT_GUARD_BRAKE_THRESHOLD);
  if (Number.isFinite(raw) && raw > 0 && raw <= 1) return raw;
  return Math.max(0.80, thresholds[thresholds.length - 1] || 0.80);
}

const THRESHOLDS = parseThresholds();
const REMIND_THRESHOLD = THRESHOLDS[0];
const RESET_RATIO = Math.max(0.20, REMIND_THRESHOLD - 0.15);
const BRAKE_ENABLED = isFlagEnabled(process.env.CONTEXT_GUARD_BRAKE, true);
const BRAKE_THRESHOLD = resolveBrakeThreshold(THRESHOLDS);
const AUTO_COPY_ENABLED = isFlagEnabled(process.env.CONTEXT_GUARD_AUTO_COPY, true);
const NOTIFY_ENABLED = !/^(1|true|yes|on)$/i.test(String(process.env.CONTEXT_GUARD_NO_NOTIFY || '').trim());

function resolveStateFile() {
  if (process.env.CONTEXT_GUARD_STATE_FILE) return process.env.CONTEXT_GUARD_STATE_FILE;
  if (process.env.PLUGIN_DATA) return path.join(process.env.PLUGIN_DATA, 'context-guard-state.json');
  return path.join(os.homedir(), '.gemini', 'state', 'context-guard-state.json');
}

const STATE_FILE = resolveStateFile();
const STATE_DIR = path.dirname(STATE_FILE);

function resolveContextLimit(modelName = '') {
  const m = String(modelName || '').toLowerCase();
  if (/gemini-4|neon|hydrogen|gemini-3|gemini-2|flash|pro/.test(m)) {
    return 512_000;
  }
  if (/claude|sonnet|opus|haiku|gpt|o[134]/.test(m)) {
    return 200_000;
  }
  return 512_000;
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

function saveState(state) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const entries = Object.entries(state)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, 50);
    fs.writeFileSync(STATE_FILE, JSON.stringify(Object.fromEntries(entries), null, 2), 'utf8');
  } catch {}
}

function inspectTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split('\n');

  let latestTokens = 0;
  let latestModel = '';
  let prevTokens = 0;
  let compactionCycles = 0;
  let subagentCalls = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.includes('"invoke_subagent"')) subagentCalls++;
    if (!line.includes('"PLANNER_RESPONSE"')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type !== 'PLANNER_RESPONSE') continue;
      const tok = (Number(obj.input_tokens) || 0) + (Number(obj.cache_read_tokens) || 0);
      if (tok <= 0) continue;
      if (prevTokens > 80_000 && tok < prevTokens * 0.5) {
        compactionCycles++;
      }
      prevTokens = tok;
      latestTokens = tok;
      if (obj.model) latestModel = obj.model;
    } catch {}
  }

  return { latestTokens, latestModel, compactionCycles, subagentCalls };
}

function countArtifacts(artifactDir) {
  try {
    if (!artifactDir || !fs.existsSync(artifactDir)) return 0;
    return fs.readdirSync(artifactDir).filter((name) => !name.startsWith('.')).length;
  } catch {
    return 0;
  }
}

function formatK(n) {
  return `${Math.round(n / 1000)}k`;
}

function renderBar(ratio) {
  const filled = Math.max(0, Math.min(10, Math.round(ratio * 10)));
  return `[${'█'.repeat(filled)}${'░'.repeat(10 - filled)}]`;
}

function copyCompactToClipboard() {
  if (!AUTO_COPY_ENABLED) return false;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('clip.exe', [], {
        input: '/compact',
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
      });
      return r.status === 0;
    }
    if (process.platform === 'darwin') {
      const r = spawnSync('pbcopy', [], {
        input: '/compact',
        encoding: 'utf8',
        timeout: 1500,
      });
      return r.status === 0;
    }
    for (const [cmd, args] of [
      ['wl-copy', []],
      ['xclip', ['-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--input']],
    ]) {
      const r = spawnSync(cmd, args, {
        input: '/compact',
        encoding: 'utf8',
        timeout: 1500,
      });
      if (r.status === 0) return true;
    }
  } catch {}
  return false;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildWindowsToastPs({ title, body, ratio, pct, usedText, persistent }) {
  const clamped = Math.max(0, Math.min(1, ratio)).toFixed(2);
  const scenarioAttr = persistent ? 'scenario="reminder"' : 'duration="short"';
  const richXml = [
    `<toast ${scenarioAttr}>`,
    '  <visual>',
    '    <binding template="ToastGeneric">',
    `      <text>${escapeXml(title)}</text>`,
    `      <text>${escapeXml(body)}</text>`,
    `      <progress title="上下文占用" value="${clamped}" valueStringOverride="${escapeXml(`${pct}% (${usedText})`)}" status="建议发送 /compact"/>`,
    '    </binding>',
    '  </visual>',
    '  <audio src="ms-winsoundevent:Notification.Reminder"/>',
    '</toast>',
  ].join('\n');

  const simpleXml = [
    `<toast ${scenarioAttr}>`,
    '  <visual>',
    '    <binding template="ToastGeneric">',
    `      <text>${escapeXml(title)}</text>`,
    `      <text>${escapeXml(body)}</text>`,
    '    </binding>',
    '  </visual>',
    '  <audio src="ms-winsoundevent:Notification.Reminder"/>',
    '</toast>',
  ].join('\n');

  const b64Rich = Buffer.from(richXml, 'utf8').toString('base64');
  const b64Simple = Buffer.from(simpleXml, 'utf8').toString('base64');

  return `
$ErrorActionPreference = 'Stop'
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
function Show-ToastXml([string]$xmlStr) {
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xmlStr)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
  $apps = @('electron.app.Antigravity', '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe')
  foreach ($id in $apps) {
    try {
      [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show($toast)
      return $true
    } catch {}
  }
  return $false
}
$rich = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Rich}'))
$simple = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Simple}'))
try {
  if (-not (Show-ToastXml $rich)) { [void](Show-ToastXml $simple) }
} catch {
  try { [void](Show-ToastXml $simple) } catch {}
}
`.trim();
}

function sendDesktopNotification({ title, body, ratio, pct, usedText, persistent }) {
  if (!NOTIFY_ENABLED) return;
  try {
    if (process.platform === 'win32') {
      const ps = buildWindowsToastPs({ title, body, ratio, pct, usedText, persistent });
      const encoded = Buffer.from(ps, 'utf16le').toString('base64');
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { detached: true, stdio: 'ignore', windowsHide: true }
      );
      child.unref();
      return;
    }
    if (process.platform === 'darwin') {
      const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = `display notification "${esc(body)}" with title "${esc(title)}" sound name "Glass"`;
      const child = spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' });
      child.unref();
      return;
    }
    if (process.platform === 'linux') {
      const child = spawn('notify-send', [title, body], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {}
}

async function main() {
  const rawInput = await readStdin();
  if (!rawInput.trim()) {
    process.stdout.write('{}');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    process.stdout.write('{}');
    return;
  }

  const convId = payload.conversationId || 'unknown';
  const transcriptPath = payload.transcriptPath || '';
  const stats = inspectTranscript(transcriptPath);
  if (!stats || stats.latestTokens <= 0) {
    process.stdout.write('{}');
    return;
  }

  const isCli = /antigravity-cli[\\/]/i.test(transcriptPath);
  const hookEventName = payload.hookEventName || 'PostInvocation';
  const model = stats.latestModel || payload.modelName || '';
  const limit = resolveContextLimit(model);
  const ratio = stats.latestTokens / limit;
  const pct = Math.round(ratio * 100);
  const usedText = `${formatK(stats.latestTokens)}/${formatK(limit)}`;
  const bar = renderBar(ratio);

  const state = loadState();
  const prev = state[convId] || {};
  const prevCycle =
    typeof prev.cycle === 'number'
      ? prev.cycle
      : typeof prev.warnedCycle === 'number'
        ? prev.warnedCycle
        : -1;

  let initialLastWarned = 0;
  if (typeof prev.lastWarnedThreshold === 'number') {
    initialLastWarned = prev.lastWarnedThreshold;
  } else if (prev.armed === false && prevCycle === stats.compactionCycles) {
    const prevRatio = (Number(prev.lastPct) || 0) / 100;
    initialLastWarned = THRESHOLDS[0];
    for (const t of THRESHOLDS) {
      if (t <= prevRatio) initialLastWarned = t;
    }
  }

  let cycle = prevCycle;
  let lastWarnedThreshold = initialLastWarned;
  let brakedCycle = typeof prev.brakedCycle === 'number' ? prev.brakedCycle : -1;
  let lastRemindedTurn = typeof prev.lastRemindedTurn === 'string' ? prev.lastRemindedTurn : '';
  let lastRemindedLevel = typeof prev.lastRemindedLevel === 'number' ? prev.lastRemindedLevel : 0;

  // Re-arm alerts and soft brake if a new compaction cycle started OR tokens dropped below RESET_RATIO
  if (stats.compactionCycles > prevCycle || ratio < RESET_RATIO) {
    lastWarnedThreshold = 0;
    brakedCycle = -1;
    lastRemindedTurn = '';
    lastRemindedLevel = 0;
    cycle = stats.compactionCycles;
  }

  // Event A: PreInvocation — 80% one-shot soft brake (desktop/IDE only, 0 model cost)
  if (hookEventName === 'PreInvocation') {
    const invocationNum = payload.invocationNum;
    const isTurnStart = invocationNum === undefined || invocationNum <= 1;
    const userInput = String(payload.lastUserInput || '').trim();
    const isSlashSafe = /^\/(compact|new|clear)(\s|$)/i.test(userInput);

    if (
      !isCli &&
      BRAKE_ENABLED &&
      isTurnStart &&
      !isSlashSafe &&
      ratio >= BRAKE_THRESHOLD &&
      brakedCycle !== stats.compactionCycles
    ) {
      const copied = copyCompactToClipboard();
      state[convId] = {
        cycle,
        lastWarnedThreshold,
        brakedCycle: stats.compactionCycles,
        lastRemindedTurn,
        lastRemindedLevel,
        lastPct: pct,
        updatedAt: Date.now(),
      };
      saveState(state);

      sendDesktopNotification({
        title: `🛑 Antigravity 已拉手刹（${pct}%）`,
        body: copied
          ? '已自动复制 /compact，直接粘贴发送即可压缩（再发一次自动放行）'
          : '本次发送已零额度拦截，建议先发 /compact 压缩（再发一次自动放行）',
        ratio,
        pct,
        usedText,
        persistent: true,
      });

      const firstLine = copied
        ? `🛑 ${pct}% 已拦！粘贴发 /compact`
        : `🛑 ${pct}% 已拦！请发 /compact`;
      const brakeMsg = [
        firstLine,
        `${bar} ${usedText}（0 额度拦截）`,
        copied ? '📋 已自动复制 /compact，直接粘贴发送即压缩' : '👉 建议立即发送 /compact 压缩',
        '💡 确认继续发送请再发一次',
      ].join('\n');

      process.stdout.write(
        JSON.stringify({
          injectSteps: [{ errorMessage: { userMessage: brakeMsg } }],
          terminationBehavior: 'terminate',
        })
      );
      return;
    }

    if (
      cycle !== prevCycle ||
      lastWarnedThreshold !== initialLastWarned ||
      brakedCycle !== prev.brakedCycle ||
      lastRemindedTurn !== (prev.lastRemindedTurn || '') ||
      lastRemindedLevel !== (prev.lastRemindedLevel || 0)
    ) {
      state[convId] = {
        cycle,
        lastWarnedThreshold,
        brakedCycle,
        lastRemindedTurn,
        lastRemindedLevel,
        lastPct: pct,
        updatedAt: Date.now(),
      };
      saveState(state);
    }

    process.stdout.write('{}');
    return;
  }

  // Event B: PostInvocation — remind on every turn once usage >= REMIND_THRESHOLD (65%),
  // deduplicated within the same turn's internal tool loop unless crossing into redline (>= 80%).
  if (ratio >= REMIND_THRESHOLD) {
    const isRedline = ratio >= BRAKE_THRESHOLD;
    const currentLevel = isRedline ? 2 : 1;
    const turnId =
      payload.initialNumSteps !== undefined
        ? `steps:${payload.initialNumSteps}`
        : payload.invocationNum !== undefined
          ? `inv:${payload.invocationNum}`
          : `at:${Date.now()}`;

    const shouldRemind = turnId !== lastRemindedTurn || currentLevel > lastRemindedLevel;

    if (shouldRemind) {
      const artifactCount = countArtifacts(payload.artifactDirectoryPath);
      const extras = [];
      if (stats.subagentCalls >= 8) extras.push(`子代理 ${stats.subagentCalls} 次`);
      if (artifactCount >= 20) extras.push(`附件 ${artifactCount} 个`);

      const firstRedlineHit = isRedline && lastWarnedThreshold < BRAKE_THRESHOLD;
      const copied = firstRedlineHit && !isCli ? copyCompactToClipboard() : false;

      let lines;
      let notifyBody;
      if (!isRedline) {
        lines = [
          `⚠️ 上下文 ${pct}%，建议 /compact`,
          `${bar} ${usedText}`,
          ...extras,
          BRAKE_ENABLED
            ? '已超 65% 每轮提醒，80% 将触发软手刹'
            : '已超 65% 每轮提醒，避免变笨或高耗额度',
        ];
        notifyBody = '已超 65%，建议尽快发送 /compact 压缩或新开对话';
      } else {
        const brakePending = BRAKE_ENABLED && brakedCycle !== stats.compactionCycles;
        lines = [
          copied ? `🚨 上下文 ${pct}%！粘贴发 /compact` : `🚨 上下文 ${pct}%！立即 /compact`,
          `${bar} ${usedText}`,
          ...extras,
          copied ? '📋 已自动复制 /compact，直接粘贴发送' : '👉 建议立即发送 /compact 压缩',
          ...(brakePending ? ['下条普通消息将触发 80% 软手刹'] : []),
        ];
        notifyBody = copied
          ? '已自动复制 /compact，直接粘贴发送即可压缩'
          : '已达 80% 红线，建议立即发送 /compact 压缩';
      }

      const msg = lines.join('\n');

      state[convId] = {
        cycle: stats.compactionCycles,
        lastWarnedThreshold: Math.max(lastWarnedThreshold, isRedline ? BRAKE_THRESHOLD : REMIND_THRESHOLD),
        brakedCycle,
        lastRemindedTurn: turnId,
        lastRemindedLevel: currentLevel,
        lastPct: pct,
        updatedAt: Date.now(),
      };
      saveState(state);

      if (!isCli) {
        sendDesktopNotification({
          title: isRedline ? `🚨 Antigravity 上下文红线（${pct}%）` : `⚠️ Antigravity 上下文提醒（${pct}%）`,
          body: notifyBody,
          ratio,
          pct,
          usedText,
          persistent: isRedline,
        });
      }

      const step = isCli
        ? { systemMessage: { systemMessage: msg } }
        : { errorMessage: { userMessage: msg } };

      process.stdout.write(
        JSON.stringify({
          injectSteps: [step],
          terminationBehavior: '',
        })
      );
      return;
    }
  }

  if (
    cycle !== prevCycle ||
    lastWarnedThreshold !== initialLastWarned ||
    brakedCycle !== prev.brakedCycle ||
    lastRemindedTurn !== (prev.lastRemindedTurn || '') ||
    lastRemindedLevel !== (prev.lastRemindedLevel || 0)
  ) {
    state[convId] = {
      cycle,
      lastWarnedThreshold,
      brakedCycle,
      lastRemindedTurn,
      lastRemindedLevel,
      lastPct: pct,
      updatedAt: Date.now(),
    };
    saveState(state);
  }

  process.stdout.write('{}');
}

main().catch(() => {
  process.stdout.write('{}');
});
