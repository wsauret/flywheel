import { RGBA } from "@opentui/core"

/** Mix normalized channels by `amount` (0..1) and round to opaque byte RGB. */
export function blendToward(color: RGBA, target: RGBA, amount: number): RGBA {
  return RGBA.fromInts(
    Math.round((color.r + (target.r - color.r) * amount) * 255),
    Math.round((color.g + (target.g - color.g) * amount) * 255),
    Math.round((color.b + (target.b - color.b) * amount) * 255),
  )
}
