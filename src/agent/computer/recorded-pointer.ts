import type { Page } from 'playwright-core';
import { quiet } from '../../runtime/lifecycle-log.js';

/** A recording annotation driven by actual mouse events, never an invented cursor path. */
const pointerOverlay = String.raw`(enabled) => {
  const key = '__clikcodeRecordingPointer';
  const scope = window;
  scope[key]?.();
  delete scope[key];
  if (!enabled) return;
  const controller = new AbortController();
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const cursor = document.createElement('div');
  cursor.style.cssText = 'position:absolute;left:0;top:0;display:none;width:16px;height:20px;filter:drop-shadow(0 1px 2px #0009);';
  cursor.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="20" viewBox="0 0 26 32"><path d="M2 2v23l6-6 5 10 5-2-5-10h9Z" fill="white" stroke="#202124" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  const ring = document.createElement('div');
  ring.style.cssText = 'position:absolute;display:none;width:22px;height:22px;margin:-11px;border:2px solid #4285f4;border-radius:50%;box-sizing:border-box;';
  shadow.append(ring, cursor);
  const mount = () => { if (!host.isConnected) document.documentElement?.append(host); };
  mount();
  document.addEventListener('DOMContentLoaded', mount, { once: true, signal: controller.signal });
  const move = (event) => {
    mount();
    cursor.style.display = 'block';
    cursor.style.transform = "translate(" + (event.clientX - 1.25) + "px," + (event.clientY - 1.25) + "px)";
  };
  document.addEventListener('mousemove', move, { capture: true, passive: true, signal: controller.signal });
  document.addEventListener('mousedown', event => {
    move(event);
    ring.style.display = 'block';
    ring.style.left = String(event.clientX) + "px";
    ring.style.top = String(event.clientY) + "px";
    ring.getAnimations().forEach(animation => animation.cancel());
    ring.animate([{ opacity: 0.9, transform: 'scale(.5)' }, { opacity: 0, transform: 'scale(1.5)' }], { duration: 500, fill: 'forwards' });
  }, { capture: true, passive: true, signal: controller.signal });
  document.addEventListener('mouseout', event => {
    if (!event.relatedTarget || event.relatedTarget instanceof HTMLIFrameElement) cursor.style.display = 'none';
  }, { capture: true, passive: true, signal: controller.signal });
  scope[key] = () => { controller.abort(); host.remove(); };
}`;

/** Install before navigation, cover existing frames too, and remove both listeners and navigation script on stop. */
export async function showRecordedPointer(page: Page): Promise<() => Promise<void>> {
  const session = await page.context().newCDPSession(page);
  let identifier: string | undefined;
  const remove = async () => {
    if (identifier) await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(quiet('agent/computer/recorded-pointer'));
    // CDP's new-document script runs in the page's main world. Use that same
    // world here: the isolated world's window cannot find its cleanup callback.
    await Promise.all(page.frames().map(frame => frame.evaluate(`(${pointerOverlay})(false)`, undefined, undefined, false).catch(quiet('agent/computer/recorded-pointer'))));
    await session.detach().catch(quiet('agent/computer/recorded-pointer'));
  };
  try {
    await session.send('Page.enable');
    ({ identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pointerOverlay})(true)` }));
    await Promise.all(page.frames().map(frame => frame.evaluate(`(${pointerOverlay})(true)`, undefined, undefined, false)));
    return remove;
  } catch (error) {
    await remove();
    throw error;
  }
}
