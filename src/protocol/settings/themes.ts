import auraTheme from "./themes/aura.json" with { type: "json" }
import ayuTheme from "./themes/ayu.json" with { type: "json" }
import azureTheme from "./themes/azure.json" with { type: "json" }
import carbonfoxTheme from "./themes/carbonfox.json" with { type: "json" }
import catppuccinTheme from "./themes/catppuccin.json" with { type: "json" }
import catppuccinFrappeTheme from "./themes/catppuccin-frappe.json" with { type: "json" }
import catppuccinMacchiatoTheme from "./themes/catppuccin-macchiato.json" with { type: "json" }
import charcoalTheme from "./themes/charcoal.json" with { type: "json" }
import cobalt2Theme from "./themes/cobalt2.json" with { type: "json" }
import draculaTheme from "./themes/dracula.json" with { type: "json" }
import everforestTheme from "./themes/everforest.json" with { type: "json" }
import flexokiTheme from "./themes/flexoki.json" with { type: "json" }
import flywheelTheme from "./themes/flywheel.json" with { type: "json" }
import gitlabDarkGreyTheme from "./themes/gitlab-dark-grey.json" with { type: "json" }
import githubTheme from "./themes/github.json" with { type: "json" }
import grokTheme from "./themes/grok.json" with { type: "json" }
import gruvboxTheme from "./themes/gruvbox.json" with { type: "json" }
import kanagawaTheme from "./themes/kanagawa.json" with { type: "json" }
import materialTheme from "./themes/material.json" with { type: "json" }
import melangeDarkTheme from "./themes/melange-dark.json" with { type: "json" }
import matrixTheme from "./themes/matrix.json" with { type: "json" }
import mercuryTheme from "./themes/mercury.json" with { type: "json" }
import monokaiTheme from "./themes/monokai.json" with { type: "json" }
import nightowlTheme from "./themes/nightowl.json" with { type: "json" }
import nordTheme from "./themes/nord.json" with { type: "json" }
import nordWaveTheme from "./themes/nord-wave.json" with { type: "json" }
import oneDarkTheme from "./themes/one-dark.json" with { type: "json" }
import orngTheme from "./themes/orng.json" with { type: "json" }
import osakaJadeTheme from "./themes/osaka-jade.json" with { type: "json" }
import palenightTheme from "./themes/palenight.json" with { type: "json" }
import peachTheme from "./themes/peach.json" with { type: "json" }
import rosepineTheme from "./themes/rosepine.json" with { type: "json" }
import solarizedTheme from "./themes/solarized.json" with { type: "json" }
import subliminalTheme from "./themes/subliminal.json" with { type: "json" }
import synthwave84Theme from "./themes/synthwave84.json" with { type: "json" }
import tokyonightTheme from "./themes/tokyonight.json" with { type: "json" }
import twilightTheme from "./themes/twilight.json" with { type: "json" }
import vercelTheme from "./themes/vercel.json" with { type: "json" }
import vesperTheme from "./themes/vesper.json" with { type: "json" }
import zenburnTheme from "./themes/zenburn.json" with { type: "json" }

/** Every built-in theme by id, with "system" for the theme that follows its host. */
export const THEMES = {
  flywheel: flywheelTheme,
  twilight: twilightTheme,
  aura: auraTheme,
  ayu: ayuTheme,
  azure: azureTheme,
  carbonfox: carbonfoxTheme,
  catppuccin: catppuccinTheme,
  "catppuccin-frappe": catppuccinFrappeTheme,
  "catppuccin-macchiato": catppuccinMacchiatoTheme,
  charcoal: charcoalTheme,
  cobalt2: cobalt2Theme,
  dracula: draculaTheme,
  everforest: everforestTheme,
  flexoki: flexokiTheme,
  "gitlab-dark-grey": gitlabDarkGreyTheme,
  github: githubTheme,
  grok: grokTheme,
  gruvbox: gruvboxTheme,
  kanagawa: kanagawaTheme,
  material: materialTheme,
  "melange-dark": melangeDarkTheme,
  matrix: matrixTheme,
  mercury: mercuryTheme,
  monokai: monokaiTheme,
  nightowl: nightowlTheme,
  nord: nordTheme,
  "nord-wave": nordWaveTheme,
  "one-dark": oneDarkTheme,
  orng: orngTheme,
  "osaka-jade": osakaJadeTheme,
  palenight: palenightTheme,
  peach: peachTheme,
  rosepine: rosepineTheme,
  solarized: solarizedTheme,
  subliminal: subliminalTheme,
  synthwave84: synthwave84Theme,
  tokyonight: tokyonightTheme,
  vercel: vercelTheme,
  vesper: vesperTheme,
  zenburn: zenburnTheme,
  system: "system",
} as const

export const THEME_NAMES: readonly string[] = Object.keys(THEMES)

/** Releases before 2026-10-27 saved four themes under other ids, and a saved
 *  config can still hold one. Each old id reads as its renamed theme until
 *  the person picks a theme again. Remove this map after 2027-01-27. */
export const RENAMED_THEME_IDS: ReadonlyMap<string, string> = new Map([["amp", "azure"], ["codex", "twilight"], ["cursor", "charcoal"], ["opencode", "peach"]])

/** Resolve an authored id, including old spellings. An absent or unknown id leaves the host default in force. */
export function namedTheme(name: string | undefined): keyof typeof THEMES | undefined {
  if (!name) return undefined
  const id = RENAMED_THEME_IDS.get(name) ?? name
  return isTheme(id) ? id : undefined
}

function isTheme(name: string): name is keyof typeof THEMES {
  return Object.hasOwn(THEMES, name)
}
