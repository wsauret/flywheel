import "../../styles/session-list.css"

/** A project's color as a small block before its neutral name (PI-INTERACTION-291).
 *  An older feed sends no color, and the block then takes the text's own. */
export function ProjectChip(props: { readonly label: string; readonly slot: number | undefined; readonly class?: string | undefined; readonly title?: string | undefined }) {
  return <span class={props.class} classList={{ "project-chip": true }} title={props.title}
    style={props.slot === undefined ? undefined : { "--project-color": `var(--fw-project-${props.slot})` }}>
    <span class="project-chip-label">{props.label}</span>
  </span>
}
