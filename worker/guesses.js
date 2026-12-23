/* ==========================================================================
   Counts wrong PINs, so a short PIN can't be found by trying them all.

   A Durable Object: one instance for the whole world, with its own storage,
   so tries from different places and addresses can't slip past each other.
   A try is counted before the PIN is checked, and taken back if it was right.

   Someone new gets 5 wrong tries a day per address. All addresses together
   get 10 a day and 50 in 30 days, so changing address doesn't help.

   A browser that has unlocked before has its own 10 a day and ignores the
   shared count, so a stranger who uses that up can't lock me out of it.
   To get in from a new browser anyway, change SESSION_KEY (or the PIN) in the
   Worker's secrets: that starts the counts again.
   ========================================================================== */

const DAY = 86400000;

export class Guesses {
  constructor(state) { this.storage = state.storage; }

  // { from: who is trying, known: have they unlocked before, epoch: changes with the secrets, right: take the try back }
  async fetch(request) {
    const { from, known, epoch, right } = await request.json();
    const now = Date.now();
    const saved = await this.storage.get("wrong");
    // Each wrong try: { at, from, known }. Nothing else runs between this read and the write below.
    let tries = (saved && saved.epoch === epoch ? saved.tries : []).filter((t) => t.at > now - 30 * DAY);

    const today = (list) => list.filter((t) => t.at > now - DAY).length;
    const mine = tries.filter((t) => t.from === from);
    const strangers = tries.filter((t) => !t.known);
    let allowed = true;
    if (right) tries = tries.filter((t) => t.from !== from);
    else if (known ? today(mine) >= 10 : today(mine) >= 5 || today(strangers) >= 10 || strangers.length >= 50) allowed = false;
    else tries.push({ at: now, from, known });

    if (allowed) await this.storage.put("wrong", { epoch, tries });
    return Response.json({ allowed });
  }
}
