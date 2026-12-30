import { icon } from "./icons";

/** Mirrors `plugins::Command` in src-tauri/src/plugins.rs. */
export interface Command {
  /** `plugin:command`, as typed after `/` (an agent has no `/`). */
  name: string;
  description: string;
  kind: "command" | "skill" | "agent" | "workflow";
}

/** Mirrors `plugins::Plugin` in src-tauri/src/plugins.rs. */
export interface Plugin {
  name: string;
  marketplace: string;
  version: string;
  commands: Command[];
  /** Why some commands may be missing, or null. */
  problem: string | null;
}

export interface PluginsOptions {
  /** The Plugins toolbox in the sidebar. */
  box: HTMLElement;
  /** Reads the enabled Claude Code plugins. */
  list(): Promise<Plugin[]>;
  errorText(err: unknown): string;
  /** A command was clicked: `text` is the start of the prompt that uses it; resolves to why it could not be typed, or null. */
  onPick(text: string): Promise<string | null>;
  /** Has the active tab's Claude reload its plugins; resolves to why it could not, or null. */
  onRefresh(): Promise<string | null>;
}

export interface Plugins {
  /** Reads the plugins again, keeping open ones open. */
  reload(): Promise<void>;
}

/** The command's full name, as Claude knows it. */
const fullName = (c: Command) => (c.kind === "agent" ? c.name : `/${c.name}`);
/** The start of a prompt that uses the command. */
const promptFor = (c: Command) => (c.kind === "agent" ? `Use the ${c.name} agent to ` : `${fullName(c)} `);

/** How each kind of command is marked: its icon and the name on hover. */
const KINDS: Record<Command["kind"], [Parameters<typeof icon>[0], string]> = {
  command: ["square-terminal", "Command"],
  skill: ["sparkles", "Skill"],
  agent: ["bot", "Agent"],
  workflow: ["workflow", "Workflow"],
};

/** The Plugins toolbox: each enabled Claude Code plugin, opened to show its commands, skills, agents and workflows. */
export function createPlugins(opts: PluginsOptions): Plugins {
  const tree = opts.box.querySelector<HTMLUListElement>(".plugins")!;
  const hint = opts.box.querySelector<HTMLElement>(".hint")!;
  const error = opts.box.querySelector<HTMLElement>(".error")!;
  /** Plugins the user opened, by `name@marketplace`; a reload keeps them open. */
  const expanded = new Set<string>();
  let shown: Plugin[] = [];
  /** Counts reads, so an answer overtaken by a later read is dropped. */
  let reads = 0;

  const span = (className: string, text = "") => Object.assign(document.createElement("span"), { className, textContent: text });

  /** A command's line: its name without the plugin's, which the plugin's own row shows, and its description. */
  function command(plugin: string, c: Command): HTMLLIElement {
    const li = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.onclick = async () => showError(await opts.onPick(promptFor(c)));
    row.className = `row command ${c.kind}`;
    row.style.paddingLeft = "30px";
    const full = fullName(c);
    row.title = [full, c.description, "Click to clear the chat and type this, unsent"].filter(Boolean).join("\n");
    const [glyph, label] = KINDS[c.kind];
    const kind = span("kind");
    kind.title = label;
    kind.append(icon(glyph, 14));
    const prefix = `${plugin}:`;
    row.append(kind, span("name", c.name.startsWith(prefix) ? `:${c.name.slice(prefix.length)}` : full));
    if (c.description) row.append(span("description", c.description));
    li.append(row);
    return li;
  }

  function item(p: Plugin): HTMLLIElement {
    const key = `${p.name}@${p.marketplace}`;
    const li = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = "row";
    row.style.paddingLeft = "8px";
    row.title = `${key} ${p.version}${p.problem ? `\n${p.problem}` : ""}`;
    const chevron = span("chevron");
    const kind = span("kind");
    kind.append(icon("plug", 14));
    row.append(chevron, kind, span("name", p.name));
    const children = document.createElement("ul");
    children.append(...p.commands.map((c) => command(p.name, c)));
    if (p.problem) {
      const problem = document.createElement("li");
      problem.className = "note error";
      problem.style.paddingLeft = "34px";
      problem.textContent = p.problem;
      children.prepend(problem);
    } else if (!p.commands.length) {
      const none = document.createElement("li");
      none.className = "note";
      none.style.paddingLeft = "34px";
      none.textContent = "No commands, skills, agents or workflows";
      children.append(none);
    }
    const show = (open: boolean) => {
      chevron.replaceChildren(icon(open ? "chevron-down" : "chevron-right", 14));
      children.hidden = !open;
      row.setAttribute("aria-expanded", String(open));
    };
    row.onclick = () => {
      const open = !expanded.has(key);
      if (open) expanded.add(key);
      else expanded.delete(key);
      show(open);
    };
    show(expanded.has(key));
    li.append(row, children);
    return li;
  }

  function showError(message: string | null) {
    error.hidden = !message;
    error.textContent = message ?? "";
    hint.hidden = shown.length > 0 || !error.hidden;
  }

  function render(message: string | null) {
    tree.replaceChildren(...shown.map(item));
    showError(message);
    hint.textContent = "No plugins you installed are enabled. Install one in Claude with /plugin.";
  }

  async function reload() {
    const read = ++reads;
    try {
      const next = await opts.list();
      if (read !== reads) return;
      shown = next;
      render(null);
    } catch (err) {
      if (read !== reads) return;
      console.error("misag: could not read the Claude plugins", err);
      render(`Plugins could not be read: ${opts.errorText(err)}. The reload button tries again.`);
    }
  }

  opts.box.querySelector<HTMLButtonElement>(".refresh")!.onclick = async () => {
    const [why] = await Promise.all([opts.onRefresh(), reload()]);
    // A failed read is the more useful one to keep.
    if (why !== null && error.hidden) showError(why);
  };

  render(null);
  hint.hidden = true;
  void reload();
  return { reload };
}
