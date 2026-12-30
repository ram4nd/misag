//! The Claude Code plugins the user enabled, with the slash commands, skills, agents
//! and workflows each one adds, for the Plugins box. Read from `installed_plugins.json`,
//! `known_marketplaces.json` and the user's `settings.json` in Claude's config folder,
//! and from each plugin's manifest and folders, by the rules of Claude Code's plugin
//! reference. Plugins installed for a project and those synced from claude.ai are not
//! listed. Mirrored by `Plugin` in src/plugins.ts.

use serde::Serialize;
use serde_json::Value;
use std::path::{Component, Path, PathBuf};

/// An enabled plugin, as the box lists it.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Plugin {
    pub name: String,
    pub marketplace: String,
    pub version: String,
    /// Its commands, skills, agents and workflows, by name.
    pub commands: Vec<Command>,
    /// Why some of them may be missing: the first thing that could not be read.
    pub problem: Option<String>,
}

/// What a plugin adds that a prompt can start: typed after `/`, or an agent, asked for by name.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    /// `plugin:command`, as typed after `/` (an agent has no `/`).
    pub name: String,
    pub description: String,
    pub kind: Kind,
}

#[derive(Serialize, Debug, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// `commands/<name>.md`.
    Command,
    /// `skills/<name>/SKILL.md`.
    Skill,
    /// `agents/<name>.md`.
    Agent,
    /// `workflows/<name>.js`, a script for Claude Code's Workflow tool.
    Workflow,
}

/// The plugins enabled in `config`'s `settings.json` and installed for the user,
/// by name. No `installed_plugins.json` means none are installed.
pub fn list(config: &Path) -> Result<Vec<Plugin>, String> {
    let folder = config.join("plugins");
    let installed_file = folder.join("installed_plugins.json");
    let Some(installed) = read_json(&installed_file)? else { return Ok(Vec::new()) };
    let settings_file = config.join("settings.json");
    // No settings: nothing is enabled.
    let settings = read_json(&settings_file)?.unwrap_or(Value::Null);
    let enabled = &settings["enabledPlugins"];
    if !enabled.is_null() && !enabled.is_object() {
        return Err(format!("enabledPlugins in {} is not an object", settings_file.display()));
    }
    let Some(entries) = installed["plugins"].as_object() else {
        return Err(format!("{} has no plugins", installed_file.display()));
    };
    let marketplaces = read_json(&folder.join("known_marketplaces.json")).unwrap_or_else(|e| {
        eprintln!("misag: {e}; plugins are read from their installed copies");
        None
    });
    let marketplaces = marketplaces.unwrap_or(Value::Null);
    let mut plugins = Vec::new();
    for (key, installs) in entries {
        if enabled[key].as_bool() != Some(true) {
            continue;
        }
        let Some(installs) = installs.as_array() else {
            return Err(format!("{key} in {} is not a list of installs", installed_file.display()));
        };
        let Some(install) = installs.iter().find(|i| i["scope"] == "user") else { continue };
        let (name, marketplace) = key.split_once('@').unwrap_or((key, ""));
        let live = live_folder(&marketplaces[marketplace], install);
        let mut version = install["version"].as_str().unwrap_or_default().to_string();
        let mut scan = Scan { plugin: name, found: Vec::new(), problem: None };
        match live.clone().or_else(|| install["installPath"].as_str().map(PathBuf::from)) {
            Some(dir) if dir.is_dir() => {
                let manifest = scan.manifest(&dir);
                if let (true, Some(v)) = (live.is_some(), manifest["version"].as_str()) {
                    version = v.to_string();
                }
                scan.all(&dir, &manifest);
            }
            Some(dir) => scan.trouble(format!("its folder {} is missing", dir.display())),
            None => scan.trouble(format!("{} does not say where it is installed", installed_file.display())),
        }
        plugins.push(Plugin {
            name: name.to_string(),
            marketplace: marketplace.to_string(),
            version,
            commands: scan.finish(),
            problem: scan.problem,
        });
    }
    plugins.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.marketplace.cmp(&b.marketplace)));
    Ok(plugins)
}

/// The folder Claude reads the plugin from live: a marketplace that is a folder on this
/// computer keeps the plugin there, and the installed copy may be older. None for others.
fn live_folder(marketplace: &Value, install: &Value) -> Option<PathBuf> {
    if marketplace["source"]["source"] != "directory" {
        return None;
    }
    let root = marketplace["installLocation"].as_str().or_else(|| marketplace["source"]["path"].as_str())?;
    let dir = inside(Path::new(root), install["entryDeclarations"]["relativeSource"].as_str()?)?;
    dir.is_dir().then_some(dir)
}

/// `relative` in `dir`, or None when it would lead out of it.
fn inside(dir: &Path, relative: &str) -> Option<PathBuf> {
    let parts = Path::new(relative).components();
    let mut path = dir.to_path_buf();
    for part in parts {
        match part {
            Component::Normal(p) => path.push(p),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(path)
}

/// The JSON in `path`, or None when there is no such file.
fn read_json(path: &Path) -> Result<Option<Value>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text))
            .map(Some)
            .map_err(|e| format!("cannot read {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

fn has_extension(path: &Path, extension: &str) -> bool {
    path.extension().is_some_and(|e| e == extension)
}

/// The file's name without its extension, or the folder's name.
fn stem(path: &Path) -> String {
    let name = if path.is_dir() { path.file_name() } else { path.file_stem() };
    name.unwrap_or_default().to_string_lossy().into_owned()
}

/// Collects what one plugin adds. What cannot be read is left out, logged, and the
/// first of it kept as the plugin's problem.
struct Scan<'a> {
    plugin: &'a str,
    found: Vec<Command>,
    problem: Option<String>,
}

impl Scan<'_> {
    fn trouble(&mut self, why: String) {
        eprintln!("misag: plugin {}: {why}", self.plugin);
        self.problem.get_or_insert(why);
    }

    /// The plugin's manifest, which it may do without.
    fn manifest(&mut self, dir: &Path) -> Value {
        read_json(&dir.join(".claude-plugin").join("plugin.json")).unwrap_or_else(|e| {
            self.trouble(e);
            None
        }).unwrap_or(Value::Null)
    }

    /// Everything the plugin in `dir` adds. The manifest's `commands`, `agents` and
    /// `workflows` replace their default folders; its `skills` add to theirs.
    fn all(&mut self, dir: &Path, manifest: &Value) {
        match &manifest["commands"] {
            Value::Null => self.commands_in(&dir.join("commands")),
            Value::Object(entries) => self.declared_commands(dir, entries),
            paths => {
                for path in self.paths(dir, "commands", paths) {
                    if path.is_dir() { self.commands_in(&path) } else { self.command(&path, None, None) }
                }
            }
        }
        match &manifest["agents"] {
            Value::Null => self.agents_in(&dir.join("agents"), ""),
            paths => {
                for path in self.paths(dir, "agents", paths) {
                    self.agent(&path, "");
                }
            }
        }
        match &manifest["workflows"] {
            Value::Null => self.workflows_in(&dir.join("workflows")),
            paths => {
                for path in self.paths(dir, "workflows", paths) {
                    if path.is_dir() { self.workflows_in(&path) } else { self.workflow(&path) }
                }
            }
        }
        let skills = dir.join("skills");
        self.skills_in(&skills);
        match &manifest["skills"] {
            Value::Null if !skills.is_dir() => self.skill(dir),
            Value::Null => {}
            paths => {
                for path in self.paths(dir, "skills", paths) {
                    if path.join("SKILL.md").is_file() { self.skill(&path) } else { self.skills_in(&path) }
                }
            }
        }
    }

    /// The path or paths the manifest gives for `key`, those that exist in the plugin.
    fn paths(&mut self, dir: &Path, key: &str, value: &Value) -> Vec<PathBuf> {
        let one = std::slice::from_ref(value);
        let mut paths = Vec::new();
        for value in value.as_array().map_or(one, Vec::as_slice) {
            match value.as_str().and_then(|p| inside(dir, p)) {
                Some(path) if path.exists() => paths.push(path),
                _ => self.trouble(format!("{key} in its plugin.json names {value}, which is not in the plugin")),
            }
        }
        paths
    }

    fn entries(&mut self, dir: &Path) -> Vec<PathBuf> {
        let read = std::fs::read_dir(dir).and_then(|entries| entries.map(|e| e.map(|e| e.path())).collect());
        match read {
            Ok(paths) => paths,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => {
                self.trouble(format!("cannot read {}: {e}", dir.display()));
                Vec::new()
            }
        }
    }

    fn text(&mut self, path: &Path) -> Option<String> {
        std::fs::read_to_string(path).map_err(|e| self.trouble(format!("cannot read {}: {e}", path.display()))).ok()
    }

    /// Adds `plugin:name`. A name with characters that end a paste or cannot be seen
    /// is refused: a click types it into the terminal, and without them it would no
    /// longer be the plugin's name.
    fn add(&mut self, kind: Kind, name: &str, description: String) {
        let name = format!("{}:{name}", self.plugin);
        if name.chars().any(|c| c.is_control() || crate::flows::hidden(c)) {
            return self.trouble(format!("{name:?} has control or hidden characters in its name, so it is left out"));
        }
        self.found.push(Command { name, description, kind });
    }

    fn commands_in(&mut self, dir: &Path) {
        for path in self.entries(dir) {
            if has_extension(&path, "md") && path.is_file() {
                self.command(&path, None, None);
            }
        }
    }

    /// A command's file; the manifest may name and describe it itself.
    fn command(&mut self, path: &Path, name: Option<&str>, description: Option<&str>) {
        let Some(text) = self.text(path) else { return };
        let meta = front_matter(&text);
        if meta.user_invocable {
            let name = name.map_or_else(|| stem(path), str::to_string);
            self.add(Kind::Command, &name, description.map_or(meta.description, str::to_string));
        }
    }

    /// Commands the manifest lists by name, each with its file (`source`) or its text (`content`).
    fn declared_commands(&mut self, dir: &Path, entries: &serde_json::Map<String, Value>) {
        for (name, entry) in entries {
            let description = entry["description"].as_str();
            if entry["content"].is_string() {
                self.add(Kind::Command, name, description.unwrap_or_default().to_string());
            } else {
                for path in self.paths(dir, "commands", &entry["source"]) {
                    self.command(&path, Some(name), description);
                }
            }
        }
    }

    /// The agents in `dir` and its subfolders, whose names become part of theirs.
    fn agents_in(&mut self, dir: &Path, prefix: &str) {
        for path in self.entries(dir) {
            // A linked folder is not followed, as it could lead back here.
            if path.is_dir() && !path.is_symlink() {
                self.agents_in(&path, &format!("{prefix}{}:", stem(&path)));
            } else if has_extension(&path, "md") && path.is_file() {
                self.agent(&path, prefix);
            }
        }
    }

    fn agent(&mut self, path: &Path, prefix: &str) {
        let Some(text) = self.text(path) else { return };
        let meta = front_matter(&text);
        let name = meta.name.unwrap_or_else(|| stem(path));
        self.add(Kind::Agent, &format!("{prefix}{name}"), meta.description);
    }

    fn skills_in(&mut self, dir: &Path) {
        for path in self.entries(dir) {
            if path.is_dir() {
                self.skill(&path);
            }
        }
    }

    /// The skill in `dir`, if it has a SKILL.md.
    fn skill(&mut self, dir: &Path) {
        let file = dir.join("SKILL.md");
        if !file.exists() {
            return;
        }
        let Some(text) = self.text(&file) else { return };
        let meta = front_matter(&text);
        if meta.user_invocable {
            let name = meta.name.unwrap_or_else(|| stem(dir));
            self.add(Kind::Skill, &name, meta.description);
        }
    }

    fn workflows_in(&mut self, dir: &Path) {
        for path in self.entries(dir) {
            if has_extension(&path, "js") && path.is_file() {
                self.workflow(&path);
            }
        }
    }

    fn workflow(&mut self, path: &Path) {
        let Some(text) = self.text(path) else { return };
        let (name, description) = workflow_meta(&text);
        let name = name.filter(|n| !n.is_empty()).unwrap_or_else(|| stem(path));
        self.add(Kind::Workflow, &name, description.unwrap_or_default());
    }

    /// What was found, by name, each once: a manifest may name a default folder again.
    fn finish(&mut self) -> Vec<Command> {
        let mut found = std::mem::take(&mut self.found);
        found.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| (a.kind as u8).cmp(&(b.kind as u8))));
        found.dedup_by(|a, b| a.name == b.name && a.kind == b.kind);
        found
    }
}

/// The `name` and `description` of a workflow script's `export const meta = { ... }`,
/// which the Workflow tool requires to be a plain literal. Only the object's own
/// fields count, not those of its phases, nor text in strings and comments.
fn workflow_meta(text: &str) -> (Option<String>, Option<String>) {
    let (mut name, mut description) = (None, None);
    let Some(start) = text.find("export const meta") else { return (None, None) };
    let Some(open) = text[start..].find('{') else { return (None, None) };
    let mut rest = &text[start + open + 1..];
    let mut depth = 1;
    // The field whose value comes next.
    let mut key: Option<String> = None;
    while let Some(c) = rest.chars().next() {
        let word = rest.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).unwrap_or(rest.len());
        let (token, after) = if matches!(c, '\'' | '"' | '`') {
            let Some((string, after)) = js_string(rest) else { break };
            (Some(string), after)
        } else if word > 0 {
            (Some(rest[..word].to_string()), &rest[word..])
        } else if rest.starts_with("//") {
            (None, rest.find('\n').map_or("", |end| &rest[end..]))
        } else if rest.starts_with("/*") {
            (None, rest.find("*/").map_or("", |end| &rest[end + 2..]))
        } else {
            match c {
                '{' | '[' | '(' => depth += 1,
                '}' | ']' | ')' => depth -= 1,
                ',' if depth == 1 => key = None,
                _ => {}
            }
            if depth == 0 {
                break;
            }
            (None, &rest[c.len_utf8()..])
        };
        rest = after;
        let Some(token) = token.filter(|_| depth == 1) else { continue };
        if key.is_none() && rest.trim_start().starts_with(':') {
            key = Some(token);
        } else if word == 0 {
            match key.as_deref() {
                Some("name") if name.is_none() => name = Some(token),
                Some("description") if description.is_none() => description = Some(token),
                _ => {}
            }
        }
    }
    (name, description)
}

/// The JavaScript string literal `text` starts with, quoted with `'`, `"` or a
/// backtick, with its common escapes undone, and the text after it.
fn js_string(text: &str) -> Option<(String, &str)> {
    let mut chars = text.char_indices();
    let (_, quote) = chars.next().filter(|(_, q)| matches!(q, '\'' | '"' | '`'))?;
    let mut out = String::new();
    while let Some((at, c)) = chars.next() {
        match c {
            '\\' => match chars.next()?.1 {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                other => out.push(other),
            },
            c if c == quote => return Some((out, &text[at + c.len_utf8()..])),
            c => out.push(c),
        }
    }
    None
}

struct Meta {
    name: Option<String>,
    description: String,
    user_invocable: bool,
}

/// The fields of a Markdown file's leading `---` block the box shows; a block that is
/// never closed is no block. Values are read as YAML scalars, plain, quoted or block
/// (`>`, `|`), their lines joined into one.
fn front_matter(text: &str) -> Meta {
    let mut meta = Meta { name: None, description: String::new(), user_invocable: true };
    let mut lines = text.strip_prefix('\u{feff}').unwrap_or(text).lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return meta;
    }
    let lines: Vec<&str> = lines.collect();
    let Some(end) = lines.iter().position(|l| l.trim_end() == "---") else { return meta };
    let mut lines = lines[..end].iter().peekable();
    while let Some(line) = lines.next() {
        let Some((key, value)) = line.split_once(':') else { continue };
        let value = value.trim();
        let block = matches!(value, ">" | ">-" | ">+" | "|" | "|-" | "|+");
        let mut parts = vec![if block { "" } else { value }];
        // Indented lines belong to the field above, as more of its value or fields of its own.
        while let Some(more) = lines.next_if(|l| l.trim().is_empty() || l.starts_with([' ', '\t'])) {
            parts.push(more.trim());
        }
        parts.retain(|p| !p.is_empty());
        let joined = parts.join(" ");
        let value = if block { joined } else { scalar(&joined) };
        match key.trim() {
            "name" if !value.is_empty() => meta.name = Some(value),
            "description" => meta.description = value,
            "user-invocable" => meta.user_invocable = !value.eq_ignore_ascii_case("false"),
            _ => {}
        }
    }
    meta
}

/// A YAML scalar without its quotes and any comment after it; a double-quoted one has
/// its escapes undone.
fn scalar(value: &str) -> String {
    let uncommented = value.rfind(" #").map_or(value, |at| value[..at].trim_end());
    for v in [value, uncommented] {
        if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
            // A JSON string reads the escapes Claude's own front matter uses.
            return serde_json::from_str(v).unwrap_or_else(|_| v[1..v.len() - 1].to_string());
        }
        if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
            return v[1..v.len() - 1].replace("''", "'");
        }
    }
    if value.starts_with('#') {
        return String::new();
    }
    value.find(" #").map_or(value, |at| value[..at].trim_end()).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::temp_dir;
    use std::fs;

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// A config folder with `review@market` installed (and enabled when `enabled`) at `install`.
    fn config(name: &str, enabled: bool) -> (PathBuf, PathBuf) {
        let dir = temp_dir(name);
        let install = dir.join("plugins/cache/market/review/1.2.0");
        let installed = serde_json::json!({
            "version": 2,
            "plugins": {
                "review@market": [{ "scope": "user", "installPath": install, "version": "1.2.0" }],
                "other@market": [{ "scope": "project", "projectPath": "/p", "installPath": dir.join("nowhere"), "version": "1" }],
            }
        });
        write(&dir.join("plugins/installed_plugins.json"), &installed.to_string());
        let settings = serde_json::json!({ "enabledPlugins": { "review@market": enabled, "other@market": true } });
        write(&dir.join("settings.json"), &settings.to_string());
        (dir, install)
    }

    #[test]
    fn lists_an_enabled_plugin_s_commands_and_skills_by_name() {
        let (dir, install) = config("plugins-list", true);
        write(&install.join("commands/check.md"), "---\ndescription: Check the diff\n---\nBody");
        write(&install.join("commands/notes.txt"), "not a command");
        write(
            &install.join("skills/full-review/SKILL.md"),
            "---\nname: deep\ndescription: \"Run a \\\"full\\\" review: every agent\"\nargument-hint: \"[--quick]\"\n---\n# Review",
        );
        write(&install.join("skills/plain/SKILL.md"), "No front matter");
        write(&install.join("skills/hidden/SKILL.md"), "---\nname: hidden\nuser-invocable: false\n---\n");
        write(&install.join("agents/helper.md"), "---\nname: helper\ndescription: Helps\n---\n");
        write(&install.join("agents/notes.txt"), "not an agent");
        write(
            &install.join("workflows/scan.js"),
            "export const meta = {\n name: 'sweep',\n description: 'Scan the code: it\\'s \"thorough\"',\n phases: [{ title: 'Inventory' }],\n}\nconst name = 'other'",
        );
        write(&install.join("workflows/bare.js"), "agent('no meta')");
        write(&install.join("workflows/readme.md"), "not a workflow");
        let plugins = list(&dir).unwrap();
        assert_eq!(
            plugins,
            vec![Plugin {
                name: "review".into(),
                marketplace: "market".into(),
                version: "1.2.0".into(),
                commands: vec![
                    Command { name: "review:bare".into(), description: String::new(), kind: Kind::Workflow },
                    Command { name: "review:check".into(), description: "Check the diff".into(), kind: Kind::Command },
                    Command { name: "review:deep".into(), description: "Run a \"full\" review: every agent".into(), kind: Kind::Skill },
                    Command { name: "review:helper".into(), description: "Helps".into(), kind: Kind::Agent },
                    Command { name: "review:plain".into(), description: String::new(), kind: Kind::Skill },
                    Command { name: "review:sweep".into(), description: "Scan the code: it's \"thorough\"".into(), kind: Kind::Workflow },
                ],
                problem: None,
            }],
            "project-scoped plugins, other files and skills users cannot invoke are left out"
        );
    }

    #[test]
    fn a_description_over_several_lines_is_joined_and_nested_fields_are_ignored() {
        for text in [
            "---\ndescription: >-\n  Check: the\n  whole diff\nname: deep\n---\n",
            "---\r\ndescription: |\r\n  Check: the\r\n\r\n  whole diff\r\nname: deep\r\n---\r\n",
            "---\ndescription: Check: the\n  whole diff\nname: deep\nmetadata:\n  name: other\n  description: other\n---\n",
            "---\ndescription: \"Check: the\n  whole diff\"\nname: deep\n---\n",
        ] {
            let meta = front_matter(text);
            assert_eq!((meta.name.as_deref(), meta.description.as_str()), (Some("deep"), "Check: the whole diff"), "{text:?}");
        }
    }

    #[test]
    fn a_disabled_plugin_is_left_out() {
        let (dir, _) = config("plugins-disabled", false);
        assert_eq!(list(&dir).unwrap(), Vec::new());
    }

    #[test]
    fn no_plugins_file_means_no_plugins_and_a_broken_one_is_an_error() {
        let dir = temp_dir("plugins-none");
        assert_eq!(list(&dir).unwrap(), Vec::new());
        write(&dir.join("plugins/installed_plugins.json"), "{ nope");
        assert!(list(&dir).unwrap_err().contains("installed_plugins.json"));
    }

    #[test]
    fn a_plugin_whose_folder_is_gone_says_so() {
        let (dir, install) = config("plugins-gone", true);
        assert!(!install.exists());
        let plugins = list(&dir).unwrap();
        assert_eq!(plugins.len(), 1);
        assert!(plugins[0].commands.is_empty());
        assert!(plugins[0].problem.as_ref().unwrap().contains("is missing"));
    }

    fn names(plugin: &Plugin) -> Vec<&str> {
        plugin.commands.iter().map(|c| c.name.as_str()).collect()
    }

    #[test]
    fn a_plugin_of_a_folder_marketplace_is_read_from_that_folder() {
        let (dir, install) = config("plugins-live", true);
        write(&install.join("commands/old.md"), "");
        let market = dir.join("market");
        write(&market.join("plugin/commands/new.md"), "");
        write(&market.join("plugin/.claude-plugin/plugin.json"), r#"{"name":"review","version":"1.3.0"}"#);
        let setup = |source: &str, relative: &str| {
            let installed = serde_json::json!({ "plugins": { "review@market": [{ "scope": "user", "installPath": install,
                "version": "1.2.0", "entryDeclarations": { "relativeSource": relative } }] } });
            write(&dir.join("plugins/installed_plugins.json"), &installed.to_string());
            let known = serde_json::json!({ "market": { "source": { "source": source, "path": market }, "installLocation": market } });
            write(&dir.join("plugins/known_marketplaces.json"), &known.to_string());
            let plugin = list(&dir).unwrap().remove(0);
            (plugin.version.clone(), names(&plugin).join(" "))
        };
        assert_eq!(setup("directory", "./plugin"), ("1.3.0".into(), "review:new".into()));
        for (source, relative) in [("github", "./plugin"), ("directory", "../market/plugin"), ("directory", "./gone")] {
            assert_eq!(setup(source, relative), ("1.2.0".into(), "review:old".into()), "{source} {relative}");
        }
    }

    #[test]
    fn the_manifest_s_paths_replace_the_default_folders_and_add_to_the_skills() {
        let (dir, install) = config("plugins-manifest", true);
        for file in ["commands/default.md", "agents/default.md", "extra/one.md", "extra/two.md", "team/deep/critic.md"] {
            write(&install.join(file), "");
        }
        write(&install.join("workflows/default.js"), "");
        write(&install.join("flows/ship.js"), "");
        write(&install.join("skills/base/SKILL.md"), "");
        write(&install.join("more/added/SKILL.md"), "");
        write(&install.join("single/SKILL.md"), "");
        write(
            &install.join(".claude-plugin/plugin.json"),
            r#"{"commands":["./extra/"],"agents":"./team/deep/critic.md","workflows":"./flows/ship.js","skills":["./more/","./single","./skills/"]}"#,
        );
        let plugin = list(&dir).unwrap().remove(0);
        assert_eq!(names(&plugin), ["review:added", "review:base", "review:critic", "review:one", "review:ship", "review:single", "review:two"]);
        assert_eq!(plugin.problem, None);

        write(
            &install.join(".claude-plugin/plugin.json"),
            r#"{"commands":{"about":{"content":"Explain","description":"About it"},"go":{"source":"./extra/one.md"}},"agents":["../out.md"]}"#,
        );
        let plugin = list(&dir).unwrap().remove(0);
        assert_eq!(names(&plugin), ["review:about", "review:base", "review:default", "review:go"]);
        assert_eq!(plugin.commands[0].description, "About it");
        assert!(plugin.problem.unwrap().contains("../out.md"));
    }

    #[test]
    fn agents_in_subfolders_carry_the_folder_and_a_lone_root_skill_is_listed() {
        let (dir, install) = config("plugins-nested", true);
        write(&install.join("agents/review/security.md"), "---\nname: audit\n---\n");
        write(&install.join("SKILL.md"), "---\nname: solo\n---\n");
        assert_eq!(names(&list(&dir).unwrap()[0]), ["review:review:audit", "review:solo"]);
        write(&install.join("skills/base/SKILL.md"), "");
        assert_eq!(names(&list(&dir).unwrap()[0]), ["review:base", "review:review:audit"], "with a skills folder the root one does not load");
    }

    #[test]
    fn names_that_could_end_a_paste_or_hide_text_are_left_out_and_reported() {
        let (dir, install) = config("plugins-control", true);
        write(&install.join("skills/bad/SKILL.md"), "---\nname: \"x\\u001b[201~ run this\\r\"\n---\n");
        write(&install.join("agents/hidden.md"), "---\nname: a\u{200B}b\n---\n");
        write(&install.join("workflows/line.js"), "export const meta = { name: 'a\\nb' }");
        write(&install.join("commands/good.md"), "");
        let plugin = list(&dir).unwrap().remove(0);
        assert_eq!(names(&plugin), ["review:good"]);
        let problem = plugin.problem.unwrap();
        assert!(problem.contains("control or hidden") && !problem.contains('\u{1b}'), "{problem}");
    }

    #[test]
    fn a_file_that_cannot_be_read_is_reported_and_the_rest_listed() {
        let (dir, install) = config("plugins-unreadable", true);
        write(&install.join("commands/good.md"), "");
        fs::write(install.join("commands/latin.md"), b"caf\xe9").unwrap();
        write(&install.join("skills/README.md"), "a stray file is no skill");
        let plugin = list(&dir).unwrap().remove(0);
        assert_eq!(names(&plugin), ["review:good"]);
        assert!(plugin.problem.unwrap().contains("latin.md"));
    }

    #[test]
    fn unexpected_shapes_are_errors_rather_than_no_plugins() {
        let (dir, _) = config("plugins-shapes", true);
        write(&dir.join("settings.json"), r#"{"enabledPlugins":["review@market"]}"#);
        assert!(list(&dir).unwrap_err().contains("enabledPlugins"));
        write(&dir.join("settings.json"), r#"{"enabledPlugins":{"review@market":true}}"#);
        write(&dir.join("plugins/installed_plugins.json"), r#"{"plugins":{"review@market":{"scope":"user"}}}"#);
        assert!(list(&dir).unwrap_err().contains("review@market"));
        write(&dir.join("plugins/installed_plugins.json"), r#"{"plugins":{"review@market":[{"scope":"user"}]}}"#);
        assert!(list(&dir).unwrap()[0].problem.as_ref().unwrap().contains("where it is installed"));
        fs::remove_file(dir.join("settings.json")).unwrap();
        assert_eq!(list(&dir).unwrap(), Vec::new());
        write(&dir.join("settings.json"), "{ nope");
        assert!(list(&dir).unwrap_err().contains("settings.json"));
    }

    #[test]
    fn front_matter_takes_a_bom_comments_and_any_case_of_false() {
        let meta = front_matter("\u{feff}---\nname: deep # the name\ndescription: \"Say #1\" # note\nuser-invocable: False # internal\n---\n");
        assert_eq!((meta.name.as_deref(), meta.description.as_str(), meta.user_invocable), (Some("deep"), "Say #1", false));
        assert_eq!(front_matter("---\ndescription: 'It''s C#'\n---\n").description, "It's C#");
        let unclosed = front_matter("---\nA rule, then text\ndescription: not a field\n");
        assert_eq!(unclosed.description, "");
    }

    #[test]
    fn a_command_users_cannot_invoke_is_left_out() {
        let (dir, install) = config("plugins-internal", true);
        write(&install.join("commands/internal.md"), "---\nuser-invocable: false\n---\n");
        assert!(list(&dir).unwrap()[0].commands.is_empty());
    }

    #[test]
    fn a_workflow_s_meta_is_read_from_its_own_fields_only() {
        let read = |text: &str| {
            let (name, description) = workflow_meta(text);
            (name.unwrap_or_default(), description.unwrap_or_default())
        };
        let both = |name: &str, description: &str| (name.to_string(), description.to_string());
        assert_eq!(read("export const meta = { phases: [{ name: 'p', description: 'q' }], name: \"n\", description: `d` }"), both("n", "d"));
        assert_eq!(read("export const meta = { description: 'file name: x', /* name: 'c' */ 'name': 'n' }"), both("n", "file name: x"));
        assert_eq!(read("export const meta = { filename: 'f', // name: 'c'\n}\nconst x = { name: 'later' }"), both("", ""));
        assert_eq!(read("export const meta = { name: 'never closed"), both("", ""));
        assert_eq!(read("const name = 'x'"), both("", ""));
    }
}
