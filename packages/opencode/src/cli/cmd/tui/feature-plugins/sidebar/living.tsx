/**
 * Living Spec sidebar panel.
 *
 * Shows three sections, each only when non-empty:
 *   1. Rules     — what living rules are loaded
 *   2. Active    — running speculation tasks (rule + per-branch progress)
 *   3. Suggestions — pending PR-quality diffs awaiting accept/reject
 *
 * Click a suggestion to (TODO future) open a review dialog.
 * For now, the CLI accept/reject commands are the way to act on suggestions.
 */

import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createMemo, For, Show, createSignal } from "solid-js"

const id = "internal:sidebar-living"

function relTime(ts: number): string {
  const dt = (Date.now() - ts) / 1000
  if (dt < 60) return `${Math.floor(dt)}s ago`
  if (dt < 3600) return `${Math.floor(dt / 60)}m ago`
  return `${Math.floor(dt / 3600)}h ago`
}

function shortID(id: string): string {
  return id.split("_").pop()?.slice(-8) ?? id
}

function View(props: { api: TuiPluginApi }) {
  const theme = () => props.api.theme.current
  const rules = createMemo(() => props.api.state.living.rules())
  const active = createMemo(() => props.api.state.living.activeTasks())
  const suggestions = createMemo(() => props.api.state.living.suggestions())

  const [openRules, setOpenRules] = createSignal(false)
  const [openActive] = createSignal(true)
  const [openSuggestions] = createSignal(true)

  const anything = createMemo(() => rules().length > 0 || active().length > 0 || suggestions().length > 0)

  return (
    <Show when={anything()}>
      <box>
        <text fg={theme().text}>
          <b>Living</b>
          <Show when={suggestions().length > 0}>
            <span style={{ fg: theme().success }}> {" ✨ "}{suggestions().length}</span>
          </Show>
          <Show when={active().length > 0}>
            <span style={{ fg: theme().warning }}> {" ◐ "}{active().length}</span>
          </Show>
        </text>

        {/* Active tasks */}
        <Show when={openActive() && active().length > 0}>
          <For each={active()}>
            {(task) => {
              const branches = () => Object.values(task.branches).sort((a, b) => a.index - b.index)
              const done = () =>
                branches().filter((b) => b.status === "completed" || b.status === "failed").length
              return (
                <box>
                  <box flexDirection="row" gap={1}>
                    <text fg={theme().warning} flexShrink={0}>
                      ◐
                    </text>
                    <text fg={theme().text} wrapMode="word">
                      {task.ruleName}
                      <span style={{ fg: theme().textMuted }}>
                        {" "}
                        {done()}/{task.speculation}
                      </span>
                    </text>
                  </box>
                  <For each={branches()}>
                    {(b) => (
                      <box flexDirection="row" gap={1} marginLeft={2}>
                        <text
                          flexShrink={0}
                          style={{
                            fg:
                              b.status === "completed"
                                ? theme().success
                                : b.status === "failed"
                                  ? theme().error
                                  : theme().warning,
                          }}
                        >
                          {b.status === "running" ? "◌" : b.status === "completed" ? "✓" : "✗"}
                        </text>
                        <text fg={theme().textMuted}>
                          br#{b.index + 1}
                          <Show when={b.errorMessage}>
                            {" "}
                            <i>{b.errorMessage}</i>
                          </Show>
                        </text>
                      </box>
                    )}
                  </For>
                </box>
              )
            }}
          </For>
        </Show>

        {/* Pending suggestions */}
        <Show when={openSuggestions() && suggestions().length > 0}>
          <For each={suggestions()}>
            {(s) => {
              const lines = () => s.diff.split("\n").length
              const allPass = () => s.verifiers.every((v) => v.pass)
              return (
                <box>
                  <box flexDirection="row" gap={1}>
                    <text fg={allPass() ? theme().success : theme().warning} flexShrink={0}>
                      ✨
                    </text>
                    <text fg={theme().text} wrapMode="word">
                      {shortID(s.id)}
                      <span style={{ fg: theme().textMuted }}>
                        {" "}
                        {lines()} lines · {relTime(s.createdAt)}
                      </span>
                    </text>
                  </box>
                  <Show when={s.verifiers.length > 0}>
                    <box flexDirection="row" gap={1} marginLeft={2}>
                      <text fg={theme().textMuted}>
                        {s.verifiers
                          .map(
                            (v) =>
                              `${v.name}${v.pass ? "✓" : "✗"}${v.metric !== undefined ? `=${v.metric}` : ""}`,
                          )
                          .join(" ")}
                      </text>
                    </box>
                  </Show>
                  <text fg={theme().textMuted} marginLeft={2}>
                    accept: opencode living suggest accept {shortID(s.id)} --branch
                  </text>
                </box>
              )
            }}
          </For>
        </Show>

        {/* Rule list (collapsed by default) */}
        <Show when={rules().length > 0}>
          <box flexDirection="row" gap={1} onMouseDown={() => setOpenRules((x) => !x)}>
            <text fg={theme().textMuted}>{openRules() ? "▼" : "▶"}</text>
            <text fg={theme().textMuted}>
              {rules().length} rule{rules().length === 1 ? "" : "s"}
            </text>
          </box>
          <Show when={openRules()}>
            <For each={rules()}>
              {(r) => (
                <box flexDirection="row" gap={1} marginLeft={2}>
                  <text fg={theme().textMuted} flexShrink={0}>
                    •
                  </text>
                  <text fg={theme().textMuted} wrapMode="word">
                    {r.name} <i>({r.fileGlob})</i>
                  </text>
                </box>
              )}
            </For>
          </Show>
        </Show>
      </box>
    </Show>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 150,
    slots: {
      sidebar_content() {
        return <View api={api} />
      },
    },
  })
}

const plugin: TuiPluginModule & { id: string } = {
  id,
  tui,
}

export default plugin
