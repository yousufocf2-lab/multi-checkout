// Search boxes search as you type (no Enter needed): the form is sent a moment after the last key.
import type { ChangeEvent } from "react";

let timer: ReturnType<typeof setTimeout> | undefined;
export function liveSearch(e: ChangeEvent<HTMLInputElement>, wait = 450) {
  const form = e.currentTarget.form;
  clearTimeout(timer);
  if (form) timer = setTimeout(() => form.requestSubmit(), wait);
}
