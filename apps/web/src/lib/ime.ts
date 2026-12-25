import type { KeyboardEvent } from "react";

/**
 * Whether a key press belongs to an input method (Japanese, Chinese, Korean…)
 * that is still composing, where Enter accepts the text rather than sending it.
 * Safari ends the composition just before that Enter and marks it only with key
 * code 229.
 */
export function isComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}
