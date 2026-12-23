import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readClipboard, writeClipboard } from "../src/clipboard.js";
import type { ClipboardOutcome, OpenIntentOutcome, OpenIntentRequest } from "../src/device-driver.js";
import { AdbDriver, parseAndroidWindowLockState } from "../src/drivers/adb.js";
import { parseUiautomatorXml, uiautomatorRotation } from "../src/drivers/uiautomator.js";

const dir = mkdtempSync(join(tmpdir(), "lusor-adb-"));
const fakeAdb = join(dir, "adb");
const log = `${fakeAdb}.log`;
writeFileSync(fakeAdb, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "$0.log"; done\necho -- >> "$0.log"\n`);
chmodSync(fakeAdb, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const driver = new AdbDriver("emulator-5554", dir, fakeAdb);
const send = (verb: string, params: Record<string, unknown>) => driver.dispatch({ verb, params });
const calls = (): string[][] =>
  existsSync(log) ? readFileSync(log, "utf8").split("--\n").filter(Boolean).map((c) => c.trimEnd().split("\n")) : [];

beforeEach(() => rmSync(log, { force: true }));

describe("AdbDriver input", () => {
  test("refuses NUL bytes before running adb", async () => {
    const out = await send("type", { text: "pass\0word", clear: true, target: { bounds: { left: 0, top: 0, right: 10, bottom: 10 } } });
    expect(out).toMatchObject({ answered: true, reply: { ok: false, error: "type: text may not contain NUL bytes" } });
    expect(calls()).toEqual([]);
  });

  test("passes shell metacharacters as one escaped argument", async () => {
    const out = await send("type", { text: "a;b $(reboot)" });
    expect(out).toMatchObject({ answered: true, reply: { ok: true } });
    expect(calls()).toEqual([["-s", "emulator-5554", "shell", "input", "text", "a\\;b%s\\$\\(reboot\\)"]]);
  });

  test("keeps a literal %s apart from a typed space", async () => {
    await send("type", { text: "50%s" });
    expect(calls().map((c) => c.at(-1))).toEqual(["50\\%", "s"]);
  });

  test("sends a tap as fixed arguments", async () => {
    await send("tap", { x: 540.4, y: 1200 });
    expect(calls()).toEqual([["-s", "emulator-5554", "shell", "input", "tap", "540", "1200"]]);
  });

  test("refuses a package or activity name that is not one", async () => {
    expect(await send("start_app", { package: "com.app;reboot" })).toMatchObject({ reply: { ok: false, error: "start_app: 'com.app;reboot' is not a package id" } });
    expect(await send("start_app", { package: "com.example.app", activity: "Main';reboot" })).toMatchObject({ reply: { ok: false } });
    expect(await send("stop_app", { package: "$(reboot)" })).toMatchObject({ reply: { ok: false } });
    expect(calls()).toEqual([]);
  });

  test("answers 501 for a verb it does not know", async () => {
    expect(await send("shell", { command: "reboot" })).toMatchObject({ answered: false, status: 501 });
    expect(calls()).toEqual([]);
  });

  test("delegates dispatch('open_intent') through subclass openIntent override after validating params", async () => {
    const seen: OpenIntentRequest[] = [];
    class CustomAdbDriver extends AdbDriver {
      override async openIntent(request: OpenIntentRequest): Promise<OpenIntentOutcome> {
        seen.push(request);
        return { answered: true, reply: { ok: true, activity: "com.example.app/.DeepLinkActivity" } };
      }
    }

    const custom = new CustomAdbDriver("emulator-5554", dir, fakeAdb);
    const ok = await custom.dispatch({
      verb: "open_intent",
      params: { url: "https://example.com/item", package: "com.example.app" },
    });
    expect(ok).toEqual({
      answered: true,
      reply: { ok: true, verb: "open_intent", exit_code: 0, error: null, activity: "com.example.app/.DeepLinkActivity" },
    });
    expect(seen).toEqual([{ url: "https://example.com/item", app: "com.example.app" }]);

    const bad = await custom.dispatch({ verb: "open_intent", params: {} });
    expect(bad).toMatchObject({ answered: true, reply: { ok: false, error: expect.stringContaining("open_intent:") } });
    expect(seen).toHaveLength(1);
    expect(calls()).toEqual([]);
  });
});

describe("AdbDriver capture", () => {
  test("dumps a fallback tree to a fresh file on the phone and removes it", async () => {
    const oneLineAdb = join(dir, "adb-one-line");
    writeFileSync(oneLineAdb, `#!/bin/sh\necho "$*" >> "$0.log"\n`, { mode: 0o755 });
    const dumping = new AdbDriver("emulator-5554", dir, oneLineAdb);
    await dumping.capture({ captureType: "state" });
    await dumping.capture({ captureType: "state" });

    const lines = readFileSync(`${oneLineAdb}.log`, "utf8").trimEnd().split("\n");
    const paths = lines.flatMap((line) => /^-s emulator-5554 shell uiautomator dump (\S+)$/.exec(line)?.[1] ?? []);
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
    for (const path of paths) {
      expect(path).toMatch(/^\/data\/local\/tmp\/lusor-ui-[0-9a-f-]{36}\.xml$/);
      const read = lines.indexOf(`-s emulator-5554 exec-out cat ${path}`);
      expect(read).toBeGreaterThan(-1);
      expect(lines.indexOf(`-s emulator-5554 shell rm -f ${path}`)).toBeGreaterThan(read);
    }
  });
});

describe("clipboard", () => {
  test("reads and writes through shell-quoted cmd clipboard over adb", async () => {
    expect(await readClipboard({ driver, platform: "android" })).toEqual({ ok: true, text: "" });
    expect(await writeClipboard({ driver, platform: "android", text: "hi" })).toEqual({ ok: true });
    expect(calls()).toEqual([
      ["-s", "emulator-5554", "shell", "'cmd'", "'clipboard'", "'get-text'"],
      ["-s", "emulator-5554", "shell", "'cmd'", "'clipboard'", "'set-text'", "'hi'"],
    ]);
  });

  test("reads and writes through a driver that answers", async () => {
    const answering = { clipboard: async (): Promise<ClipboardOutcome> => ({ answered: true, reply: { text: "hello", ok: true } }) };
    expect(await readClipboard({ driver: answering, platform: "android" })).toEqual({ ok: true, text: "hello" });
    expect(await writeClipboard({ driver: answering, platform: "android", text: "hello" })).toEqual({ ok: true });
  });
});

const XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="1">`
  + `<node class="android.widget.FrameLayout" resource-id="" text="" scrollable="true" enabled="true" bounds="[0,0][1080,2400]">`
  + `<node class="android.widget.TextView" resource-id="android:id/title" text="Network &amp; internet" clickable="true" enabled="true" bounds="[0,200][1080,400]" />`
  + `<node class="android.widget.TextView" text="Below the screen" bounds="[0,2400][1080,2600]" />`
  + `<node class="android.widget.Button" content-desc="Say &quot;hi&quot;" bounds="[0,2300][1080,2500]" />`
  + `</node></hierarchy>`;

describe("parseUiautomatorXml", () => {
  test("reads visible nodes with their depth, words and flags", () => {
    const nodes = parseUiautomatorXml(XML, { width: 1080, height: 2400 });
    expect(nodes.map((n) => [n.stable_id, n.class_name, n.depth, n.visibility_pct])).toEqual([
      ["node_001", "android.widget.FrameLayout", 0, 100],
      ["node_002", "android.widget.TextView", 1, 100],
      ["node_003", "android.widget.Button", 1, 50],
    ]);
    expect(nodes[0]).toMatchObject({ resource_id: null, text: null, flags: { scrollable: true, clickable: false } });
    expect(nodes[1]).toMatchObject({ resource_id: "android:id/title", text: "Network & internet", flags: { clickable: true, enabled: true } });
    expect(nodes[2]).toMatchObject({ content_desc: 'Say "hi"', bounds: { left: 0, top: 2300, right: 1080, bottom: 2500 } });
  });

  test("reports paint order only where siblings can be compared", () => {
    const xml = `<hierarchy rotation="0">`
      + `<node class="Root" bounds="[0,0][1080,2400]" drawing-order="1">`
      + `<node class="Player" bounds="[0,0][1080,2169]" drawing-order="2" />`
      + `<node class="Page" bounds="[0,0][1080,2001]" drawing-order="1" />`
      + `<node class="Unordered" bounds="[0,2169][1080,2337]" drawing-order="0" />`
      + `<node class="Dropped" bounds="[0,2400][1080,2600]" drawing-order="3">`
      + `<node class="Orphan" bounds="[0,2300][1080,2400]" drawing-order="1" />`
      + `</node></node></hierarchy>`;
    const nodes = parseUiautomatorXml(xml, { width: 1080, height: 2400 });
    expect(nodes.map((n) => [n.class_name, n.drawing_order])).toEqual([
      ["Root", undefined], ["Player", 2], ["Page", 1], ["Unordered", undefined], ["Orphan", undefined],
    ]);
    expect(parseUiautomatorXml(XML, { width: 1080, height: 2400 }).some((n) => "drawing_order" in n)).toBe(false);
  });

  test("keeps the words of a password field out of the tree", () => {
    const xml = `<hierarchy rotation="0"><node class="android.widget.EditText" resource-id="com.example:id/password" text="hunter2" `
      + `content-desc="hunter2" password="true" focusable="true" bounds="[0,0][1080,200]" /></hierarchy>`;
    const [field] = parseUiautomatorXml(xml, { width: 1080, height: 2400 });
    expect(field).toMatchObject({ resource_id: "com.example:id/password", text: null, content_desc: null, flags: { focusable: true, password: true } });
    expect(JSON.stringify(field)).not.toContain("hunter2");
    expect(parseUiautomatorXml(XML, { width: 1080, height: 2400 }).map((n) => n.flags.password)).toEqual([undefined, undefined, undefined]);
  });

  test("reads the rotation", () => {
    expect(uiautomatorRotation(XML)).toBe(1);
    expect(uiautomatorRotation("<hierarchy>")).toBe(0);
  });
});

const ANDROID_15_POLICY_UNLOCKED = `WINDOW MANAGER POLICY STATE (dumpsys window policy)
    mSafeMode=false mSystemReady=true mSystemBooted=true
    mAwake=true
    mScreenOnEarly=true mScreenOnFully=true
    mKeyguardDrawComplete=true mWindowManagerDrawComplete=true
    mShowingDream=false mDreamingLockscreen=false
    isKeyguardShowing=false
    KeyguardServiceDelegate
      showing=false
      inputRestricted=false
      occluded=false
      secure=false
      dreaming=false
      screenState=SCREEN_STATE_ON
      interactiveState=INTERACTIVE_STATE_AWAKE
`;

describe("parseAndroidWindowLockState", () => {
  test("returns unlocked for Android 15 unlocked dumpsys window policy output", () => {
    expect(parseAndroidWindowLockState(ANDROID_15_POLICY_UNLOCKED)).toBe("unlocked");
  });

  test("returns locked when keyguard, lockscreen, dreaming, or screen-off flags are set", () => {
    expect(
      parseAndroidWindowLockState(`mAwake=true\nmScreenOnFully=true\nmDreamingLockscreen=false\nisKeyguardShowing=true`),
    ).toBe("locked");
    expect(
      parseAndroidWindowLockState(`mAwake=true\nmScreenOnFully=true\nmDreamingLockscreen=true\nisKeyguardShowing=false`),
    ).toBe("locked");
    expect(
      parseAndroidWindowLockState(`mAwake=false\nmScreenOnFully=false\nmDreamingLockscreen=false\nisKeyguardShowing=false`),
    ).toBe("locked");
    expect(
      parseAndroidWindowLockState(`mAwake=true\nmScreenOnFully=false\nisKeyguardShowing=false`),
    ).toBe("locked");
    expect(
      parseAndroidWindowLockState(`mInteractive=false\nisKeyguardShowing=false`),
    ).toBe("locked");
    expect(
      parseAndroidWindowLockState(`mShowingLockscreen=true\nmAwake=true`),
    ).toBe("locked");
  });

  test("handles legacy mShowingLockscreen and mCurrentFocus fallback", () => {
    expect(parseAndroidWindowLockState(`mShowingLockscreen=false\nmAwake=true`)).toBe("unlocked");
    expect(
      parseAndroidWindowLockState(`mShowingLockscreen=false\nmCurrentFocus=Window{a1b2c3 u0 com.android.settings/com.android.settings.Settings}`),
    ).toBe("unlocked");
    expect(
      parseAndroidWindowLockState(`mShowingLockscreen=false\nmCurrentFocus=Window{a1b2c3 u0 StatusBar}`),
    ).toBe("uncertain");
    expect(parseAndroidWindowLockState(`mShowingLockscreen=false\nmCurrentFocus=null`)).toBe("uncertain");
  });

  test("scopes showing=true/false to KeyguardServiceDelegate", () => {
    expect(
      parseAndroidWindowLockState(`KeyguardServiceDelegate\n  showing=true\n  screenState=SCREEN_STATE_ON`),
    ).toBe("locked");
    expect(
      parseAndroidWindowLockState(`KeyguardServiceDelegate\n  showing=false\n  screenState=SCREEN_STATE_ON\n  interactiveState=INTERACTIVE_STATE_AWAKE`),
    ).toBe("unlocked");
    expect(
      parseAndroidWindowLockState(`InputMethod\n  showing=true\nmAwake=true\nmScreenOnFully=true\nisKeyguardShowing=false`),
    ).toBe("unlocked");
  });

  test("returns uncertain for empty, garbage, or incomplete output", () => {
    expect(parseAndroidWindowLockState("")).toBe("uncertain");
    expect(parseAndroidWindowLockState("   \n\t  ")).toBe("uncertain");
    expect(parseAndroidWindowLockState("error: device offline")).toBe("uncertain");
    expect(parseAndroidWindowLockState("mAwake=true\nmScreenOnFully=true")).toBe("uncertain");
    expect(parseAndroidWindowLockState("isKeyguardShowing=false")).toBe("uncertain");
  });
});

describe("AdbDriver.deviceDetails", () => {
  function makeStubAdb(name: string, scriptBody: string): { driver: AdbDriver; logPath: string } {
    const bin = join(dir, name);
    const logPath = `${bin}.log`;
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${logPath}"\n${scriptBody}\n`, { mode: 0o755 });
    return { driver: new AdbDriver("emulator-5554", dir, bin), logPath };
  }

  test("returns unlocked details from dumpsys window policy in one adb call", async () => {
    const { driver: stub, logPath } = makeStubAdb(
      "adb-unlocked",
      `cat <<'EOF'\n${ANDROID_15_POLICY_UNLOCKED}EOF`,
    );
    const details = await stub.deviceDetails();
    expect(details).toEqual({
      status: "connected",
      locked: false,
      screen_lock_state: "unlocked",
      device_info: { platform: "android", slow_drag_ms: 800, screen_lock_events: true },
    });
    expect(readFileSync(logPath, "utf8").trimEnd().split("\n")).toEqual([
      "-s emulator-5554 shell dumpsys window policy",
    ]);
  });

  test("returns locked details when keyguard is showing", async () => {
    const { driver: stub } = makeStubAdb(
      "adb-locked",
      `printf 'mAwake=true\\nmScreenOnFully=true\\nisKeyguardShowing=true\\n'`,
    );
    expect(await stub.deviceDetails()).toEqual({
      status: "connected",
      locked: true,
      screen_lock_state: "locked",
      device_info: { platform: "android", slow_drag_ms: 800, screen_lock_events: true },
    });
  });

  test("falls back to full dumpsys window when policy output is uncertain", async () => {
    const { driver: stub, logPath } = makeStubAdb(
      "adb-fallback",
      `if [ "$*" = "-s emulator-5554 shell dumpsys window policy" ]; then\n  printf ''\nelse\n  printf 'mShowingLockscreen=false\\nmCurrentFocus=Window{1 u0 com.android.settings/.Settings}\\n'\nfi`,
    );
    expect(await stub.deviceDetails()).toEqual({
      status: "connected",
      locked: false,
      screen_lock_state: "unlocked",
      device_info: { platform: "android", slow_drag_ms: 800, screen_lock_events: true },
    });
    expect(readFileSync(logPath, "utf8").trimEnd().split("\n")).toEqual([
      "-s emulator-5554 shell dumpsys window policy",
      "-s emulator-5554 shell dumpsys window",
    ]);
  });

  test("preserves fail-closed details when adb fails or output is unparseable", async () => {
    const { driver: failing } = makeStubAdb("adb-fail", "exit 1");
    expect(await failing.deviceDetails()).toEqual({
      device_info: { platform: "android", slow_drag_ms: 800 },
    });

    const { driver: empty } = makeStubAdb("adb-empty", "printf ''");
    expect(await empty.deviceDetails()).toEqual({
      device_info: { platform: "android", slow_drag_ms: 800 },
    });
  });
});

describe("AdbDriver app launch", () => {
  function makeLaunchStub(name: string, scriptBody: string): { driver: AdbDriver; readCalls: () => string[][] } {
    const bin = join(dir, name);
    const logPath = `${bin}.log`;
    writeFileSync(
      bin,
      `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${logPath}"; done\necho -- >> "${logPath}"\n${scriptBody}\n`,
      { mode: 0o755 },
    );
    const readCalls = (): string[][] =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8").split("--\n").filter(Boolean).map((c) => c.trimEnd().split("\n"))
        : [];
    return { driver: new AdbDriver("emulator-5554", dir, bin), readCalls };
  }

  test("resolves launcher activity and launches via am start -W with MAIN/LAUNCHER flags for .DefaultIcon and inner classes", async () => {
    const { driver: aliasDriver, readCalls: aliasCalls } = makeLaunchStub(
      "adb-launch-alias",
      `if [ "$4" = "cmd" ]; then\n  printf 'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\\r\\ncom.example.app/.DefaultIcon\\r\\n'\nelse\n  printf 'Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] cmp=com.example.app/.DefaultIcon }\\nStatus: ok\\nComplete\\n'\nfi`,
    );

    const out = await aliasDriver.dispatch({ verb: "open_app", params: { package: "com.example.app" } });
    expect(out).toMatchObject({ answered: true, reply: { ok: true, verb: "open_app" } });
    expect(aliasCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
      ["-s", "emulator-5554", "shell", "am", "start", "-W", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", "'com.example.app/.DefaultIcon'"],
    ]);

    const { driver: innerDriver, readCalls: innerCalls } = makeLaunchStub(
      "adb-launch-inner",
      `if [ "$4" = "cmd" ]; then\n  printf 'priority=0 preferredOrder=0\\ncom.example.app/com.example.app.MainActivity$DefaultIcon\\n'\nelse\n  printf 'Status: ok\\nComplete\\n'\nfi`,
    );

    const innerOut = await innerDriver.dispatch({ verb: "start_app", params: { app: "com.example.app" } });
    expect(innerOut).toMatchObject({ answered: true, reply: { ok: true, verb: "start_app" } });
    expect(innerCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
      ["-s", "emulator-5554", "shell", "am", "start", "-W", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", "'com.example.app/com.example.app.MainActivity$DefaultIcon'"],
    ]);

    const { driver: explicitDriver, readCalls: explicitCalls } = makeLaunchStub(
      "adb-launch-explicit",
      `printf 'Status: ok\\nComplete\\n'`,
    );
    const explicitOut = await explicitDriver.dispatch({ verb: "open_app", params: { package: "com.example.app", activity: ".SettingsActivity" } });
    expect(explicitOut).toMatchObject({ answered: true, reply: { ok: true, verb: "open_app" } });
    expect(explicitCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "am", "start", "-W", "-n", "'com.example.app/.SettingsActivity'"],
    ]);
  });

  test("falls back to monkey when resolve-activity fails, prints No activity found, or am start fails", async () => {
    const { driver: noActDriver, readCalls: noActCalls } = makeLaunchStub(
      "adb-launch-no-activity",
      `if [ "$4" = "cmd" ]; then\n  printf 'No activity found\\n'\nfi`,
    );
    expect(await noActDriver.dispatch({ verb: "startapp", params: { package: "com.example.app" } })).toMatchObject({
      answered: true,
      reply: { ok: true, verb: "startapp" },
    });
    expect(noActCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
      ["-s", "emulator-5554", "shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"],
    ]);

    const { driver: failResolveDriver, readCalls: failResolveCalls } = makeLaunchStub(
      "adb-launch-resolve-fail",
      `if [ "$4" = "cmd" ]; then\n  printf 'Unknown command\\n' >&2\n  exit 1\nfi`,
    );
    expect(await failResolveDriver.dispatch({ verb: "start_app", params: { package: "com.example.app" } })).toMatchObject({
      answered: true,
      reply: { ok: true },
    });
    expect(failResolveCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
      ["-s", "emulator-5554", "shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"],
    ]);

    const { driver: failAmDriver, readCalls: failAmCalls } = makeLaunchStub(
      "adb-launch-am-fail",
      `if [ "$4" = "cmd" ]; then\n  printf 'com.example.app/.BrokenActivity\\n'\nelif [ "$4" = "am" ]; then\n  printf 'Error: Activity class does not exist.\\n'\nfi`,
    );
    expect(await failAmDriver.dispatch({ verb: "open_app", params: { package: "com.example.app" } })).toMatchObject({
      answered: true,
      reply: { ok: true },
    });
    expect(failAmCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
      ["-s", "emulator-5554", "shell", "am", "start", "-W", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", "'com.example.app/.BrokenActivity'"],
      ["-s", "emulator-5554", "shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"],
    ]);
  });

  test("rejects spoofed packages and unsafe characters in resolve-activity output and falls back safely", async () => {
    const unsafeOutputs = [
      ["spoofed-pkg", "com.other.app/.MainActivity"],
      ["quote-inject", "com.example.app/.Main';reboot"],
      ["subshell-inject", "com.example.app/.Main$(id)"],
      ["space-inject", "com.example.app/.Main --es k v"],
    ] as const;

    for (const [label, output] of unsafeOutputs) {
      const { driver: stub, readCalls } = makeLaunchStub(
        `adb-launch-${label}`,
        `if [ "$4" = "cmd" ]; then\n  cat <<'EOF'\n${output}\nEOF\nfi`,
      );
      expect(await stub.dispatch({ verb: "open_app", params: { package: "com.example.app" } })).toMatchObject({
        answered: true,
        reply: { ok: true },
      });
      expect(readCalls()).toEqual([
        ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
        ["-s", "emulator-5554", "shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"],
      ]);
    }
  });

  async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(path)) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
      await Bun.sleep(10);
    }
  }

  test("does not swallow caller abort during resolve-activity or am start", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    const { driver: stub, readCalls } = makeLaunchStub("adb-launch-abort", "exit 0");
    const out = await stub.dispatch({ verb: "open_app", params: { package: "com.example.app" } }, controller.signal);
    expect(out).toMatchObject({ answered: false, status: 503 });
    expect(readCalls()).toEqual([]);
  });

  test("aborts cleanly while resolve-activity is in flight without falling back to monkey", async () => {
    const marker = join(dir, "resolve-in-flight.started");
    const controller = new AbortController();
    const { driver: stub, readCalls } = makeLaunchStub(
      "adb-launch-abort-resolve-inflight",
      `if [ "$4" = "cmd" ]; then\n  printf 'started\\n' > "${marker}"\n  exec sleep 30\nfi`,
    );
    const pending = stub.dispatch({ verb: "open_app", params: { package: "com.example.app" } }, controller.signal);
    await waitForFile(marker);
    controller.abort(new Error("cancelled during resolve-activity"));
    const out = await pending;
    expect(out).toMatchObject({ answered: false, status: 503 });
    expect(readCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
    ]);
  });

  test("aborts cleanly while am start -W is in flight without falling back to monkey", async () => {
    const marker = join(dir, "am-start-in-flight.started");
    const controller = new AbortController();
    const { driver: stub, readCalls } = makeLaunchStub(
      "adb-launch-abort-am-inflight",
      `if [ "$4" = "cmd" ]; then\n  printf 'com.example.app/.MainActivity\\n'\nelif [ "$4" = "am" ]; then\n  printf 'started\\n' > "${marker}"\n  exec sleep 30\nfi`,
    );
    const pending = stub.dispatch({ verb: "open_app", params: { package: "com.example.app" } }, controller.signal);
    await waitForFile(marker);
    controller.abort(new Error("cancelled during am start"));
    const out = await pending;
    expect(out).toMatchObject({ answered: false, status: 503 });
    expect(readCalls()).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "com.example.app"],
      ["-s", "emulator-5554", "shell", "am", "start", "-W", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", "'com.example.app/.MainActivity'"],
    ]);
  });
});
