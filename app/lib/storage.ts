/**
 * `localStorage` behind a getter of its own. In a browser with site data
 * blocked, merely reading `window.localStorage` throws a SecurityError — before
 * any helper's try/catch around `getItem` can catch it. Handing helpers this
 * object instead moves that first touch inside their own guard, so a refused
 * store reads as an empty one rather than taking the page down.
 */
export const browserStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};
