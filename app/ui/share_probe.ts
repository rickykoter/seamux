// node app/ui/share_probe.ts — the share controls' model (share_model.ts),
// a pure module, which Node runs as TypeScript.
import { canRestart, CHANNEL_NOTE, turnText, chipCount, deliveryNote, doneText, firstLine, heldText, OFF, PASTE_NOTE, recent, RECENT, RESTART_ASK, waiting, type Prompt } from "./share_model.ts";
import { bannerKnock, chip, extrasSwitch, knockText, left, normalize, ordered, pill, sharedElsewhere, sharedHere, stale, statusLine, type ShareView } from "./share_model.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

const v = (o: Partial<ShareView>): ShareView => normalize(o);

// The popover's states.
const off = v({});
ok("off: nothing shared here", !sharedHere(off, "p1") && pill(off, "p1") === "" && statusLine(off, "p1") === "Not shared.");
ok("off: the chip offers to share", chip(off, "p1").text === "Share" && !chip(off, "p1").disabled);
ok("a bad status reads as off", normalize({ status: "weird" as never }).status === "off");
ok("null reads as off", normalize(null).status === "off" && normalize(undefined).knocks.length === 0);

const starting = v({ status: "starting", surface: "p1" });
ok("starting: shared here, pill waits", sharedHere(starting, "p1") && pill(starting, "p1") === "LIVE …");
ok("starting: says the tunnel is coming", statusLine(starting, "p1").startsWith("Starting a Cloudflare tunnel"));

const live = v({
  status: "live", surface: "p1", url: "https://a-b.trycloudflare.com", expiresInS: 12 * 3600 - 61,
  guests: [
    { id: 4, name: "Ana", level: "read-only", typing: false },
    { id: 2, name: "Sam", level: "read-write", typing: true },
    { id: 3, name: "Bo", level: "read-only", typing: false },
    { id: 5, name: "Cy", level: "read-write", typing: false },
  ],
});
ok("live: the pill counts guests", pill(live, "p1") === "LIVE 4", pill(live, "p1"));
ok("live: the status says Cloudflare and time left", statusLine(live, "p1") === "Live through Cloudflare · 11h 58m left", statusLine(live, "p1"));
ok("live: the chip reads Sharing", chip(live, "p1").text === "Sharing");
ok("live elsewhere: this pane's chip is off and says why", chip(live, "p2").disabled && sharedElsewhere(live, "p2") && pill(live, "p2") === "");
ok("live elsewhere: no ring or pill here", !sharedHere(live, "p2"));
ok("an empty surface is never shared", !sharedHere(v({ status: "live", surface: "" }), ""));

const err = v({ status: "error", message: "cloudflared isn't installed." });
ok("error: the status is the message", statusLine(err, "p1") === "cloudflared isn't installed.");
ok("error: not shared, chip offers again", !sharedHere(err, "p1") && chip(err, "p1").text === "Share");
ok("error without a message still says something", statusLine(v({ status: "error" }), "p1") === "The share stopped.");

ok("time left reads in hours and minutes", left(3 * 3600 + 5 * 60) === "3h 5m left" && left(300) === "5m left" && left(10) === "under a minute left");

// Guest ordering: read-write first, then join order; typing doesn't move anyone.
ok("guests: read-write first, then by join", ordered(live.guests).map((g) => g.name).join() === "Sam,Cy,Bo,Ana", ordered(live.guests).map((g) => g.name));
const typed = { ...live, guests: live.guests.map((g) => ({ ...g, typing: g.name === "Ana" })) };
ok("guests: typing doesn't reorder", ordered(typed.guests).map((g) => g.name).join() === "Sam,Cy,Bo,Ana");
ok("ordering leaves the view's list alone", live.guests[0].name === "Ana");

// The banner and the stale-knock guard.
const knocking = v({ ...live, knocks: [
  { id: 9, name: "Zed", level: "read-only", waited_s: 1 },
  { id: 7, name: "Kim", level: "read-write", waited_s: 30 },
] });
ok("the banner shows the longest-waiting knock", bannerKnock(knocking, "p1")?.id === 7);
ok("no banner off the shared pane", bannerKnock(knocking, "p2") === null);
ok("no banner with no knocks", bannerKnock(live, "p1") === null);
ok("a knock's line names its level", knockText({ id: 7, name: "Kim", level: "read-write", waited_s: 0 }).includes("type") && knockText({ id: 9, name: "Zed", level: "read-only", waited_s: 0 }).includes("watch"));
ok("a knock still waiting is not stale", !stale(knocking, 7));
const after = v({ ...knocking, knocks: knocking.knocks.filter((k) => k.id !== 7) });
ok("a knock answered elsewhere is stale", stale(after, 7));
ok("…and the banner moves to the next", bannerKnock(after, "p1")?.id === 9);
ok("every knock is stale once the share is off", stale(off, 9));

// The switch for the pages behind it.
ok("switch: off by default, and a view without it reads off", !normalize({}).extras && !normalize({ extras: "yes" as never }).extras);
ok("switch: shown only on the shared, live pane", extrasSwitch(live, "p1").show && !extrasSwitch(live, "p2").show && !extrasSwitch(starting, "p1").show && !extrasSwitch(off, "p1").show);
const lit = { ...live, extras: true };
ok("switch: on says what guests see and how to hide it", extrasSwitch(lit, "p1").on && extrasSwitch(lit, "p1").title.includes("Click to hide"));
ok("switch: off says what turning it on adds", !extrasSwitch(live, "p1").on && extrasSwitch(live, "p1").title.includes("full scenarios"));

// Guests' prompts (plan multiplayer-prompts).
{
  const P = (id: number, state: Prompt["state"], why = "", text = `t${id}`): Prompt => ({ id, guest: 1, name: "Sam", text, state, why, at: id });
  const live = normalize({ status: "live", surface: "S1", prompts: [P(1, "sent", "paste"), P(2, "dropped", "host"), P(3, "failed", "x"), P(4, "sent", "paste"), P(5, "queued"), P(6, "held", "asking")] });
  ok("prompts: an old view has none", normalize({ status: "live" }).prompts.length === 0);
  ok("prompts: waiting is queued and held, in order", JSON.stringify(waiting(live).map((p) => p.id)) === "[5,6]");
  ok("prompts: the chip counts the waiting ones on the shared pane", chipCount(live, "S1") === 2);
  ok("prompts: no count on another pane, or with no share", chipCount(live, "S2") === 0 && chipCount(OFF, "S1") === 0);
  ok("prompts: recent is the newest finished, newest first", JSON.stringify(recent(live).map((p) => p.id)) === "[4,3,2]" && RECENT === 3);
  ok("prompts: a hold says why", heldText("asking") === "held: Claude is asking" && heldText("host-typing") === "held: you're typing" && heldText("not-claude") === "held: Claude isn't running" && heldText("") === "held");
  ok("prompts: a finished row says what became of it", doneText(P(1, "sent")) === "sent" && doneText(P(2, "dropped", "host")) === "you dropped it" && doneText(P(2, "dropped", "sender")) === "dropped by its sender" && doneText(P(3, "failed")) === "didn't send");
  ok("prompts: a kicked or departed guest's prompts say so", doneText(P(2, "dropped", "kicked")) === "dropped: you removed them" && doneText(P(2, "dropped", "left")) === "dropped: they left");
  ok("prompts: an old view has no log error", normalize({ status: "live" }).promptLogError === "");
  ok("prompts: a long prompt shows its first line", firstLine("fix it\nand test") === "fix it …" && firstLine("one line") === "one line");
}

{
  const live = normalize({ status: "live" });
  ok("channel: an old view has none", live.channel === "none" && normalize({ status: "live", channel: "bogus" as "live" }).channel === "none");
  ok("channel: pasting until it's live", deliveryNote(live) === PASTE_NOTE && deliveryNote({ ...live, channel: "live" }) === CHANNEL_NOTE);
  ok("channel: the restart is offered on a live share without one", canRestart(live) && !canRestart({ ...live, channel: "live" }) && !canRestart(normalize({ status: "starting" })) && !canRestart(OFF));
  ok("turn: nobody holding shows nothing", turnText(live) === "" && normalize({ status: "live" }).turn === null);
  ok("turn: the holder shows by name", turnText(normalize({ status: "live", turn: { id: 2, name: "Rin" } })) === "Rin has the keys");
  ok("channel: the ask names the warning to accept and the paste until then", RESTART_ASK.includes("I am using this for local development") && RESTART_ASK.includes("still pasted"));
}

console.log(`share_probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
