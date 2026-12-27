/** Which option of a vendor's sign-in method menu is taken without asking -- the one place the rule lives (the native screen and the
 * service's headless sign-in both answer through it). The order every sign-in follows: the browser method (its localhost callback)
 * where a callback reaches this machine, else the device method (headless / device code), which any browser can finish. A question
 * that is not a method menu, and a menu without the option wanted, stay the person's: this returns undefined. */
const METHOD_MENU = /login method|sign.?in method|how would you like to (?:log|sign) ?in|authenticat(?:e|ion) method/i;

export function pickSignInMethod(title: string, choices: readonly string[], callbacks: boolean): number | undefined {
  if (!METHOD_MENU.test(title)) return undefined;
  const wanted = callbacks ? /\bbrowser\b/i : /\b(?:headless|device)\b/i;
  const at = choices.findIndex((choice) => wanted.test(choice));
  return at >= 0 ? at : undefined;
}
