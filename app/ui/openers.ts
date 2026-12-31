// Where a view's links and framed pages open. The Mac's window opens them in
// the Dock (panelinks.ts), the phone's page on a page of its own
// (phone_more.ts); each says how once, before it makes a view. Lookout and
// the Bosun import this and not panelinks.ts, which brings the Dock and its
// terminals along, and those end every attached terminal as they load.
export type Pages = { origin: string | null; up: boolean; reason: string | null };

export type Openers = {
  follow(url: string, id: number | null, e?: MouseEvent, say?: (m: string) => void): Promise<void>;
  openFile(path: string, at: { line?: number; col?: number }, id: number | null, e?: MouseEvent): Promise<void>;
  openPage(path: string, title: string, from?: string, fallback?: string): Promise<void>;
  /** A framed page hands a link over; whether it was taken. */
  openFramed(d: object, from: string): Promise<boolean>;
  /** Where the pages to frame are served. */
  pages(): Promise<Pages>;
  /** The Mac's own window: a page can open beside its workspace's terminal,
   *  and the Mac's other apps can be opened. */
  mac: boolean;
};

let how: Openers | null = null;
export const setOpeners = (o: Openers): void => void (how = o);
export const openers = (): Openers => {
  if (!how) throw new Error("nothing says where links open");
  return how;
};
export const follow: Openers["follow"] = (...a) => openers().follow(...a);
export const openFile: Openers["openFile"] = (...a) => openers().openFile(...a);
