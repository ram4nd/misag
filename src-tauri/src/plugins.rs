//! The Claude Code plugins the user enabled, with the slash commands, skills, agents
//! and workflows each one adds, for the Plugins box. Read from `installed_plugins.json` and the
//! user's `settings.json` in Claude's config folder. Mirrored by `Plugin` in
//! src/plugins.ts.

use serde::Serialize;
use serde_json::Value;
use std::path::Path;

/// An enabled plugin, as the box lists it.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Plugin {
    pub name: String,
    pub marketplace: String,
    pub version: String,
    /// Its commands, skills, agents and workflows, by name.
    pub commands: Vec<Command>,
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
    let installed_file = config.join("plugins").join("installed_plugins.json");
    let Some(installed) = read_json(&installed_file)? else { return Ok(Vec::new()) };
    // No settings: nothing is enabled.
    let settings = read_json(&config.join("settings.json"))?.unwrap_or(Value::Null);
    let enabled = |key: &str| settings["enabledPlugins"][key].as_bool() == Some(true);
    let Some(entries) = installed["plugins"].as_object() else {
        return Err(format!("{} has no plugins", installed_file.display()));
    };
    let mut plugins = Vec::new();
    for (key, installs) in entries {
        if !enabled(key) {
            continue;
        }
        let Some(install) = installs.as_array().and_then(|a| a.iter().find(|i| i["scope"] == "user")) else { continue };
        let Some(path) = install["installPath"].as_str() else { continue };
        let (name, marketplace) = key.split_once('@').unwrap_or((key, ""));
        plugins.push(Plugin {
            name: name.to_string(),
            marketplace: marketplace.to_string(),
            version: install["version"].as_str().unwrap_or_default().to_string(),
            commands: commands(name, Path::new(path)),
        });
    }
    plugins.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.marketplace.cmp(&b.marketplace)));
    Ok(plugins)
}

/// The JSON in `path`, or None when there is no such file.
fn read_json(path: &Path) -> Result<Option<Value>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| format!("cannot read {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

/// The commands, skills, agents and workflows of the plugin `plugin` installed at `dir`, by name. Files
/// that cannot be read are left out: the box lists what it can.
fn commands(plugin: &str, dir: &Path) -> Vec<Command> {
    let mut found = Vec::new();
    for entry in read_dir(&dir.join("commands")) {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "md") && path.is_file() {
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            let meta = front_matter(&std::fs::read_to_string(&path).unwrap_or_default());
            found.push(Command { name: format!("{plugin}:{stem}"), description: meta.description, kind: Kind::Command });
        }
    }
    for entry in read_dir(&dir.join("skills")) {
        let Ok(text) = std::fs::read_to_string(entry.path().join("SKILL.md")) else { continue };
        let Some(folder) = entry.file_name().to_str().map(str::to_string) else { continue };
        let meta = front_matter(&text);
        if meta.user_invocable {
            let name = meta.name.unwrap_or(folder);
            found.push(Command { name: format!("{plugin}:{name}"), description: meta.description, kind: Kind::Skill });
        }
    }
    for entry in read_dir(&dir.join("agents")) {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "md") && path.is_file() {
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            let meta = front_matter(&std::fs::read_to_string(&path).unwrap_or_default());
            let name = meta.name.unwrap_or_else(|| stem.to_string());
            found.push(Command { name: format!("{plugin}:{name}"), description: meta.description, kind: Kind::Agent });
        }
    }
    for entry in read_dir(&dir.join("workflows")) {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "js") && path.is_file() {
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            let (name, description) = workflow_meta(&std::fs::read_to_string(&path).unwrap_or_default());
            let name = name.unwrap_or_else(|| stem.to_string());
            found.push(Command { name: format!("{plugin}:{name}"), description: description.unwrap_or_default(), kind: Kind::Workflow });
        }
    }
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

/// The `name` and `description` of a workflow script's `export const meta = { ... }`,
/// which the Workflow tool requires to be a plain literal. Only the first of each
/// after `export const meta` counts, so the phases' fields are not mistaken for them.
fn workflow_meta(text: &str) -> (Option<String>, Option<String>) {
    let Some(start) = text.find("export const meta") else { return (None, None) };
    let meta = &text[start..];
    let field = |key: &str| {
        let mut rest = meta;
        while let Some(at) = rest.find(key) {
            let before = rest[..at].chars().next_back();
            let after = rest[at + key.len()..].trim_start();
            rest = &rest[at + key.len()..];
            // A whole key: `name:`, not `filename:`.
            if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
                continue;
            }
            if let Some(value) = after.strip_prefix(':') {
                return js_string(value.trim_start());
            }
        }
        None
    };
    (field("name"), field("description"))
}

/// The JavaScript string literal `text` starts with, quoted with `'`, `"` or a
/// backtick, with its common escapes undone.
fn js_string(text: &str) -> Option<String> {
    let mut chars = text.chars();
    let quote = chars.next().filter(|q| matches!(q, '\'' | '"' | '`'))?;
    let mut out = String::new();
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next()? {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                other => out.push(other),
            },
            c if c == quote => return Some(out),
            c => out.push(c),
        }
    }
    None
}

fn read_dir(dir: &Path) -> impl Iterator<Item = std::fs::DirEntry> {
    std::fs::read_dir(dir).into_iter().flatten().flatten()
}

struct Meta {
    name: Option<String>,
    description: String,
    user_invocable: bool,
}

/// The fields of a Markdown file's leading `---` block the box shows. Values are
/// read as YAML scalars, plain, quoted or block (`>`, `|`), their lines joined into one.
fn front_matter(text: &str) -> Meta {
    let mut meta = Meta { name: None, description: String::new(), user_invocable: true };
    let mut lines = text.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return meta;
    }
    let mut lines = lines.take_while(|l| l.trim_end() != "---").peekable();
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
            "user-invocable" => meta.user_invocable = value != "false",
            _ => {}
        }
    }
    meta
}

/// A YAML scalar without its quotes; a double-quoted one has its escapes undone.
fn scalar(value: &str) -> String {
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        // A JSON string reads the escapes Claude's own front matter uses.
        return serde_json::from_str(value).unwrap_or_else(|_| value[1..value.len() - 1].to_string());
    }
    if value.len() >= 2 && value.starts_with('\'') && value.ends_with('\'') {
        return value[1..value.len() - 1].replace("''", "'");
    }
    value.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::temp_dir;
    use std::fs;
    use std::path::PathBuf;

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
    fn a_plugin_whose_folder_is_gone_is_listed_without_commands() {
        let (dir, install) = config("plugins-gone", true);
        assert!(!install.exists());
        let plugins = list(&dir).unwrap();
        assert_eq!(plugins.len(), 1);
        assert!(plugins[0].commands.is_empty());
    }
}
