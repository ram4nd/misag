import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const backend = vi.hoisted(() => ({
  /** What flow_start returns. */
  started: { runId: 7, clear: false, prompt: "Review the diff" as string | null },
  calls: [] as string[],
  /** What claude_tab_sessions answers, one each, in order; the last one stays. */
  sessions: [{}] as (Record<string, string> | Error)[],
  /** The arguments of each flow_unsent call. */
  unsent: [] as unknown[],
  /** What flow_unsent returns, or the error it fails with. */
  unsentReply: true as boolean | Error,
  /** What the next flow_runs calls answer, one each, in order; then `runs`. */
  runsReplies: [] as Promise<unknown[]>[],
  /** What flow_runs returns once `runsReplies` is used up. */
  runs: [] as unknown[],
  /** What flow_tab_titles returns, or the error it fails with. */
  tabTitles: [] as { tabId: string; title: string }[] | Error,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    backend.calls.push(cmd);
    if (cmd === "flow_unsent") {
      backend.unsent.push(args);
      if (backend.unsentReply instanceof Error) throw backend.unsentReply;
      return backend.unsentReply;
    }
    if (cmd === "flow_start") return backend.started;
    if (cmd === "flow_runs") return backend.runsReplies.shift() ?? backend.runs;
    if (cmd === "flow_tab_titles") {
      if (backend.tabTitles instanceof Error) throw backend.tabTitles;
      return backend.tabTitles;
    }
    if (cmd === "flow_continue") return { stepId: "fix", prompt: "Fix what the review found", briefs: true };
    if (cmd === "flow_resume") return { stepId: "s", prompt: "Go on with the step", briefs: false };
    if (cmd === "claude_tab_sessions") {
      const answer = backend.sessions.length > 1 ? backend.sessions.shift() : backend.sessions[0];
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (cmd === "flow_cleared") return { state: "gone" };
    return null;
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(async () => true) }));

import { createRunController, type RunController } from "./runController";
import type { Flow, Run } from "./flows";

interface Tab {
  tabId: string;
}

const decoder = new TextDecoder();
let typed: string[];
let locks: boolean[];
let runs: RunController<Tab>;
let busy: boolean;
let background: boolean;
let live: () => Promise<boolean>;
/** Whether Claude's screen shows a question. */
let asks = false;
let write: (text: string) => void | Promise<void>;
/** Called as a flow takes or releases the tab's lock. */
let onLock: () => void;
const tab: Tab = { tabId: "t1" };
/** The ids of the runs shown each time the list is drawn. */
let shownRuns: number[][];
/** Each tab title the controller gave a tab, as "tabId: title". */
let retitled: string[];
/** The tab ▶ starts a flow in, or null when no tab is open. */
let activeTab: Tab | null;
/** Each error the flows box showed. */
let boxErrors: (string | null)[];

beforeEach(() => {
  vi.useFakeTimers();
  typed = [];
  locks = [];
  busy = false;
  background = false;
  live = async () => true;
  asks = false;
  write = (text) => void typed.push(text);
  onLock = () => {};
  backend.calls = [];
  backend.unsent = [];
  backend.runs = [];
  backend.unsentReply = true;
  backend.runsReplies = [];
  backend.tabTitles = [];
  shownRuns = [];
  retitled = [];
  activeTab = tab;
  boxErrors = [];
  backend.started = { runId: 7, clear: false, prompt: "Review the diff" };
  runs = createRunController<Tab>({
    flows: { showRuns: (here) => shownRuns.push(here.map((r) => r.id)), showBoxError: (e) => boxErrors.push(e), reload: async () => {} },
    errorText: String,
    tabs: () => [tab],
    active: () => activeTab,
    label: () => "tab 1",
    busy: () => busy,
    waitsInBackground: () => background,
    live: (_t) => live(),
    asks: () => asks,
    write: (_t, data) => write(decoder.decode(data)),
    editors: () => [],
    markWaiting: () => {},
    retitle: (t, title) => retitled.push(`${t.tabId}: ${title}`),
    lockChanged: (_t, locked) => {
      locks.push(locked);
      onLock();
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const flow = { id: 1, name: "Review", unconfirmed: false } as Flow;

describe("starting a flow", () => {
  test("with no tab open says to start Claude in a folder first", async () => {
    activeTab = null;
    await runs.start(flow);
    expect(boxErrors).toEqual([
      "Flows run in a Claude session: start one by picking a folder in your worktree, then press ▶ again.",
    ]);
    expect(backend.calls).not.toContain("flow_start");
  });
});

describe("a flow sending a prompt", () => {
  test("clears what the person typed first", async () => {
    runs.typed(tab, "half a thought");
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed).toEqual(["\x03", "\x1b[200~Review the diff\x1b[201~", "\r"]);
  });

  test("leaves an input the person did not type in alone", async () => {
    runs.typed(tab, "sent\r");
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed).toEqual(["\x1b[200~Review the diff\x1b[201~", "\r"]);
  });

  for (const [key, chunks] of [
    ["Alt+Enter", ["first line", "\x1b\r"]],
    ["a backslash before Enter", ["first line\\", "\r"]],
    ["a backslash and Enter at once", ["first line\\\r"]],
  ] as const) {
    test(`a newline from ${key} leaves the input counted as typed in`, async () => {
      for (const chunk of chunks) runs.typed(tab, chunk);
      const done = runs.start(flow);
      await vi.runAllTimersAsync();
      await done;
      expect(typed[0]).toBe("\x03");
    });
  }

  for (const [key, chunks] of [
    ["Esc pressed on its own before Enter", ["half a thought", "\x1b", "\r"]],
    ["an Enter after a newline", ["first line\\", "\r", "\r"]],
    ["an Enter after Alt+Enter", ["first line", "\x1b\r", "\r"]],
    ["a backslash and a focus report before Enter", ["first line\\", "\x1b[I", "\r", "\r"]],
  ] as const) {
    test(`${key} sends the input`, async () => {
      for (const chunk of chunks) runs.typed(tab, chunk);
      const done = runs.start(flow);
      await vi.runAllTimersAsync();
      await done;
      expect(typed).toEqual(["\x1b[200~Review the diff\x1b[201~", "\r"]);
    });
  }

  test("a backslash the flow cleared away does not turn the next Enter into a newline", async () => {
    runs.typed(tab, "half a thought\\");
    let done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    runs.typed(tab, "\r");
    typed = [];
    done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed).toEqual(["\x1b[200~Review the diff\x1b[201~", "\r"]);
  });

  test("a focus report from the terminal does not count as typing", async () => {
    runs.typed(tab, "\x1b[O");
    runs.typed(tab, "\x1b[I");
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed).toEqual(["\x1b[200~Review the diff\x1b[201~", "\r"]);
  });

  test.each([
    ["an OSC color reply (BEL)", "\x1b]11;rgb:1e1e/1e1e/1e1e\x07"],
    ["an OSC color reply (ST)", "\x1b]10;rgb:ffff/ffff/ffff\x1b\\"],
    ["a DCS reply", "\x1bP1$r0m\x1b\\"],
    ["a primary device attributes reply", "\x1b[?62;22c"],
    ["a secondary device attributes reply", "\x1b[>1;10;0c"],
    ["a cursor position report", "\x1b[12;40R"],
    ["a status report", "\x1b[0n"],
    ["a color scheme report", "\x1b[?997;1n"],
    ["a mode report", "\x1b[?2026;2$y"],
    ["a window size report", "\x1b[8;40;120t"],
    ["a kitty keyboard flags reply", "\x1b[?1u"],
    ["an SGR mouse report", "\x1b[<64;10;5M\x1b[<0;10;5m"],
    ["an urxvt mouse report", "\x1b[96;10;5M"],
    ["an X10 mouse report", "\x1b[M`*%"],
  ])("%s from the terminal does not count as typing", async (_name, reply) => {
    runs.typed(tab, reply);
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed).toEqual(["\x1b[200~Review the diff\x1b[201~", "\r"]);
  });

  test("a terminal reply after an Enter still sends the input", async () => {
    runs.typed(tab, "half a thought");
    runs.typed(tab, "\r\x1b]11;rgb:1e1e/1e1e/1e1e\x07");
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed).toEqual(["\x1b[200~Review the diff\x1b[201~", "\r"]);
  });

  test("a focus report leaves what the person typed counted", async () => {
    runs.typed(tab, "a");
    runs.typed(tab, new TextEncoder().encode("\x1b[O"));
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed[0]).toBe("\x03");
  });

  test("an Enter followed by a focus report still sends the input", async () => {
    runs.typed(tab, "half a thought");
    runs.typed(tab, "\r\x1b[O");
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(typed).toEqual(["\x1b[200~Review the diff\x1b[201~", "\r"]);
  });

  test("locks the tab's keyboard until the prompt is sent", async () => {
    const done = runs.start(flow);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs.locked(tab)).toBe(true);
    await vi.runAllTimersAsync();
    await done;
    expect(runs.locked(tab)).toBe(false);
    expect(locks).toEqual([true, false]);
  });

  test("clears and locks when going on from a step as well", async () => {
    runs.typed(tab, "x");
    const done = runs.proceed({ id: 7, tabId: "t1", stepId: "s", flowId: 1, status: "waiting" } as unknown as Run, "ok");
    await vi.advanceTimersByTimeAsync(0);
    expect(runs.locked(tab)).toBe(true);
    await vi.runAllTimersAsync();
    expect(await done).toBeNull();
    expect(typed).toEqual(["\x03", "\x1b[200~Fix what the review found\x1b[201~", "\r"]);
    expect(runs.locked(tab)).toBe(false);
  });
});

describe("going on from a step", () => {
  const run = { id: 7, tabId: "t1", stepId: "s", flowId: 1, status: "running" } as unknown as Run;
  const working = "Claude is working in tab 1; interrupt it (Esc) or wait for its reply, then go on, or stop the run with ■.";
  const waiting =
    "Claude in tab 1 is waiting on background tasks, which wake it for another turn; go on once they finish, or stop the run with ■.";

  test("going on while Claude is busy types nothing and says why", async () => {
    busy = true;
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe(working);
    const resumed = runs.resume(run);
    await vi.runAllTimersAsync();
    expect(await resumed).toBe(working);
    expect(backend.calls).not.toContain("flow_continue");
    expect(backend.calls).not.toContain("flow_resume");
    expect(backend.calls).toContain("flow_runs");
    expect(typed).toEqual([]);
    expect(locks).toEqual([]);
  });

  test("a waiting run is refused too while Claude is busy", async () => {
    busy = true;
    const picked = runs.proceed({ ...run, status: "manual" }, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe(working);
    expect(backend.calls).not.toContain("flow_continue");
    expect(typed).toEqual([]);
  });

  test("going on while Claude waits on background tasks types nothing and says why", async () => {
    background = true;
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe(waiting);
    expect(backend.calls).not.toContain("flow_continue");
    expect(backend.calls).toContain("flow_runs");
    expect(typed).toEqual([]);
  });

  test("Claude not running wins over Claude busy", async () => {
    busy = true;
    live = async () => false;
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe("Claude is not running in tab 1; start it there first, or stop the run.");
  });

  test("Claude starting to work while the pick waits for its check is refused", async () => {
    live = async () => {
      // Claude's title updates while the check is under way.
      busy = true;
      return true;
    };
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe(working);
    expect(backend.calls).not.toContain("flow_continue");
    expect(typed).toEqual([]);
  });

  test("Claude starting to work as the pick takes the tab's lock is refused", async () => {
    onLock = () => {
      busy = true;
    };
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe(working);
    expect(backend.calls).not.toContain("flow_continue");
    expect(typed).toEqual([]);
    expect(locks).toEqual([true, false]);
  });

  test("goes on once Claude is idle again", async () => {
    busy = true;
    const refused = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    await refused;
    busy = false;
    const done = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await done).toBeNull();
    expect(backend.calls).toContain("flow_continue");
    expect(typed).toEqual(["\x1b[200~Fix what the review found\x1b[201~", "\r"]);
  });

  const left = "Claude left the run's tab before this step's prompt was sent; start Claude there and press Continue to send it again.";

  /** Claude runs for the first `n` checks, then has left the tab. */
  function leavesAfter(n: number) {
    let checks = 0;
    live = async () => ++checks <= n;
  }

  test("a step prompt Claude left the tab before makes the run wait at the new step for Continue", async () => {
    // Claude runs when the pick is checked, and has left by the time the prompt is typed.
    leavesAfter(1);
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    // The run's note says so, in the run bar and the Flows box.
    expect(await picked).toBeNull();
    expect(backend.unsent).toEqual([{ runId: 7, stepId: "fix", briefs: true, why: left }]);
    expect(typed).toEqual([]);
  });

  test("Continue's prompt Claude left the tab before names the step flow_resume gave", async () => {
    leavesAfter(1);
    const resumed = runs.resume({ ...run, status: "attention" } as Run);
    await vi.runAllTimersAsync();
    expect(await resumed).toBeNull();
    expect(backend.calls).toContain("flow_resume");
    expect(backend.unsent).toEqual([{ runId: 7, stepId: "s", briefs: false, why: left }]);
  });

  test("a prompt that could not be typed at all makes the run wait as well", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    write = (text) => {
      if (text.startsWith("\x1b[200~")) throw new Error("the pty is gone");
      typed.push(text);
    };
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBeNull();
    expect(backend.unsent).toEqual([
      {
        runId: 7,
        stepId: "fix",
        briefs: true,
        why: "This step's prompt could not be typed into the run's tab (Error: the pty is gone); press Continue to send it again.",
      },
    ]);
    expect(runs.locked(tab)).toBe(false);
  });

  test("a run that could not be made to wait says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    leavesAfter(1);
    backend.unsentReply = new Error("database is locked");
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe(
      "The step's prompt was not sent, and the run could not be made to wait (Error: database is locked): pick an output to go on, or stop it with ■.",
    );
  });

  test("a run that moved on meanwhile is not said to wait", async () => {
    leavesAfter(1);
    backend.unsentReply = false;
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBe("The step's prompt was not sent, and the run had already moved on.");
  });

  test("a paste Claude left before its Enter is cleared before the next prompt", async () => {
    leavesAfter(2);
    const picked = runs.proceed(run, "ok");
    await vi.runAllTimersAsync();
    expect(await picked).toBeNull();
    expect(typed).toEqual(["\x1b[200~Fix what the review found\x1b[201~"]);
    typed = [];
    live = async () => true;
    const resumed = runs.resume({ ...run, status: "attention" } as Run);
    await vi.runAllTimersAsync();
    expect(await resumed).toBeNull();
    expect(typed).toEqual(["\x03", "\x1b[200~Go on with the step\x1b[201~", "\r"]);
  });
});

describe("starting a flow", () => {
  test("is refused while Claude waits on background tasks, as their turn would be taken for the briefing's reply", async () => {
    background = true;
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(backend.calls).not.toContain("flow_start");
    expect(typed).toEqual([]);
  });

  test("one that clears still starts while Claude waits on background tasks", async () => {
    background = true;
    backend.started = { runId: 7, clear: true, prompt: null };
    const done = runs.start({ ...flow, clear: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(backend.calls).toContain("flow_start");
    expect(typed).toEqual(["\x1b[200~/clear\x1b[201~", "\r"]);
    await vi.runAllTimersAsync();
    await done;
  });
});

describe("reading the runs", () => {
  test("a reply that comes in after a newer one is dropped", async () => {
    let answerOld!: (runs: unknown[]) => void;
    backend.runsReplies = [new Promise((resolve) => (answerOld = resolve)), Promise.resolve([])];
    const old = runs.poll();
    await runs.poll();
    expect(shownRuns).toEqual([[]]);
    answerOld([{ id: 7, tabId: "t1", flowId: 1, stepId: "s", status: "manual", outputs: ["ok"] }]);
    await old;
    // The newer reply no longer has the run (it moved on): the older reply must not bring it back.
    expect(shownRuns).toEqual([[]]);
    expect(runs.waiting(tab)).toBe(false);
  });
});

describe("a tab that does not take what is typed", () => {
  const refuse = () => {
    // As the tab does: the write is sent, and fails later.
    write = () => Promise.reject(new Error("its program is not reading input"));
  };

  test("a step's prompt it refuses is not submitted, and the run waits for the person", async () => {
    refuse();
    const done = runs.proceed({ id: 7, tabId: "t1", stepId: "s", flowId: 1, status: "waiting" } as unknown as Run, "ok");
    await vi.runAllTimersAsync();
    expect(await done).toBeNull();
    expect(backend.calls).toContain("flow_unsent");
    expect(JSON.stringify(backend.unsent)).toContain("could not be typed");
  });

  test("a briefing it refuses stops the run, saying why", async () => {
    refuse();
    const done = runs.start(flow);
    await vi.runAllTimersAsync();
    await done;
    expect(backend.calls).toContain("flow_stop");
  });

});


describe("a tab title step", () => {
  test("names the open tab Claude titled and skips one that is gone", async () => {
    backend.tabTitles = [
      { tabId: "t1", title: "Fix login bug" },
      { tabId: "closed", title: "Old" },
    ];
    await runs.poll();
    expect(retitled).toEqual(["t1: Fix login bug"]);
  });

  test("titles that cannot be read leave the runs shown", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    backend.tabTitles = new Error("busy");
    backend.runs = [{ id: 3, tabId: "t1", status: "running", outputs: [] }];
    await runs.poll();
    expect(retitled).toEqual([]);
    expect(shownRuns.at(-1)).toEqual([3]);
  });
});

describe("a slash command typed into the active tab", () => {
  const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
  async function finish<R>(work: Promise<R>): Promise<R> {
    await vi.advanceTimersByTimeAsync(40_000);
    return work;
  }

  beforeEach(() => {
    activeTab = tab;
    backend.runs = [];
    backend.sessions = [{ t1: "old" }, { t1: "old" }, { t1: "new" }];
  });

  test("is sent", async () => {
    expect(await finish(runs.sendCommand("/reload-plugins"))).toBeNull();
    expect(typed).toEqual([paste("/reload-plugins"), "\r"]);
  });

  test("goes unsent into a cleared chat once Claude reports the new session", async () => {
    expect(await finish(runs.draftInClearChat("/review:deep "))).toBeNull();
    expect(typed).toEqual([paste("/clear"), "\r", paste("/review:deep ")]);
    expect(locks).toEqual([true, false]);
    // The draft counts as typed text: a refresh leaves it alone, and another pick clears it first.
    typed = [];
    expect(await finish(runs.sendCommand("/reload-plugins"))).toContain("not sent yet");
    expect(typed).toEqual([]);
    backend.sessions = [{ t1: "new" }, { t1: "newer" }];
    await finish(runs.draftInClearChat("/review:check "));
    expect(typed).toEqual(["\x03", paste("/clear"), "\r", paste("/review:check ")]);
  });

  test("is not typed when the chat does not clear", async () => {
    backend.sessions = [{ t1: "old" }];
    expect(await finish(runs.draftInClearChat("/review:deep "))).toContain("did not clear");
    expect(typed).toEqual([paste("/clear"), "\r"]);
  });

  test("clears nothing when Claude never reported a session there, as the clear could not be seen", async () => {
    backend.sessions = [{}];
    expect(await finish(runs.draftInClearChat("/review:deep "))).toContain("Nothing was cleared");
    expect(typed).toEqual([]);
  });

  test("a failed or missing session report after the clear is asked again", async () => {
    backend.sessions = [{ t1: "old" }, new Error("busy"), {}, { t1: "new" }];
    expect(await finish(runs.draftInClearChat("/review:deep "))).toBeNull();
    expect(typed.at(-1)).toBe(paste("/review:deep "));
  });

  test("reports that keep failing after the clear say the chat may be cleared", async () => {
    backend.sessions = [{ t1: "old" }, new Error("disk gone")];
    const why = await finish(runs.draftInClearChat("/review:deep "));
    expect(why).toContain("may have been cleared");
    expect(why).toContain("disk gone");
  });

  test("Claude leaving after the clear gets nothing pasted into its shell", async () => {
    write = (text) => {
      typed.push(text);
      if (text === "\r") live = async () => false;
    };
    expect(await finish(runs.draftInClearChat("/review:deep "))).toContain("Claude left");
    expect(typed).toEqual([paste("/clear"), "\r"]);
  });

  test("Claude leaving between a command's paste and its Enter gets no Enter", async () => {
    write = (text) => {
      typed.push(text);
      live = async () => false;
    };
    expect(await finish(runs.sendCommand("/reload-plugins"))).toContain("Claude left");
    expect(typed).toEqual([paste("/reload-plugins")]);
  });

  test("a tab that takes no input says so, and is free again afterwards", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    write = () => Promise.reject("closed");
    expect(await finish(runs.sendCommand("/x"))).toBe("Could not type into tab 1: closed");
    expect(locks).toEqual([true, false]);
    write = (text) => void typed.push(text);
    expect(await finish(runs.sendCommand("/x"))).toBeNull();
  });

  test("is refused when it cannot be known whether a flow runs in the tab", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    backend.runsReplies = [Promise.reject("no database")];
    expect(await finish(runs.sendCommand("/x"))).toContain("whether a flow runs");
    expect(typed).toEqual([]);
  });

  test("control characters in the text cannot end its paste", async () => {
    await finish(runs.sendCommand("/x\x1b[201~\r\x9b"));
    expect(typed[0]).toBe(paste("/x[201~"));
  });

  test("a flow pressed while a command waits for its clear says why it does not start", async () => {
    const pick = runs.draftInClearChat("/review:deep ");
    await vi.advanceTimersByTimeAsync(0);
    await runs.start({ id: 1, name: "Deploy", archived: false, clear: false, unconfirmed: false });
    expect(boxErrors.at(-1)).toContain("command is being typed");
    expect(backend.calls).not.toContain("flow_start");
    await finish(pick);
  });

  test("types nothing, not even Ctrl+C, while Claude asks a question, as Enter could approve it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    runs.typed(tab, "draft");
    asks = true;
    expect(await finish(runs.draftInClearChat("/review:deep "))).toContain("asking a question");
    expect(typed).toEqual([]);
    // What was typed there is still known to be unsent.
    asks = false;
    expect(await finish(runs.sendCommand("/x"))).toContain("not sent yet");
  });

  test("a question that comes up between the paste and its Enter gets no Enter", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    write = (text) => {
      typed.push(text);
      asks = true;
    };
    expect(await finish(runs.sendCommand("/reload-plugins"))).toContain("asking a question");
    expect(typed).toEqual([paste("/reload-plugins")]);
  });

  test("a second pick while the first waits for its clear types nothing", async () => {
    const first = runs.draftInClearChat("/review:deep ");
    expect(await runs.draftInClearChat("/review:check ")).toContain("already");
    await finish(first);
    expect(typed.at(-1)).toBe(paste("/review:deep "));
  });

  test("types nothing without a tab, without Claude, while Claude works, or in a tab running a flow", async () => {
    const both = async () => [await finish(runs.sendCommand("/x")), await finish(runs.draftInClearChat("/x "))];
    activeTab = null;
    for (const why of await both()) expect(why).toContain("Claude tab");
    activeTab = tab;
    live = async () => false;
    for (const why of await both()) expect(why).toContain("Claude tab");
    live = async () => true;
    busy = true;
    for (const why of await both()) expect(why).toContain("is working");
    busy = false;
    backend.runs = [{ id: 7, flowId: 1, tabId: "t1", status: "running" }];
    for (const why of await both()) expect(why).toContain("flow");
    expect(typed).toEqual([]);
  });
});
