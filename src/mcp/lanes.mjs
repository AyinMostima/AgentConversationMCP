// Work that is done a few at a time where its time goes by waiting for a cloud, and one at a time where
// it takes this computer's disk. Two things of which one lies in the other are never done together.
import { samePlace, within } from './place-paths.mjs';

/** How many at once: a removal in the cloud is a few short calls. On a machine reached by a login, and here, one. */
export const LANES = { b2: 4, drive: 3 };

/**
 * `take()` gives what waits, in order, as {id, key, store}; `begin(id)` is told when one starts and
 * does it, and tells itself what went wrong. `start()` looks for what can begin now, and is called again whenever something was added.
 */
export function startLanes({ take, begin, lanes = LANES }) {
  const going = new Map();
  const lies = (one, other) => within(samePlace(one), samePlace(other));
  const free = ({ key, store }) => {
    const all = [...going.values()];
    return all.filter((each) => each.store === store).length < (lanes[store] ?? 1) && !all.some((each) => lies(each.key, key) || lies(key, each.key));
  };
  const start = () => {
    for (const { id, key, store } of take()) {
      if (going.has(id) || !free({ key, store })) continue;
      const one = { key, store };
      going.set(id, one);
      // Whichever ends first makes room for the next, also for one that was added meanwhile.
      one.work = Promise.resolve().then(() => begin(id)).catch(() => undefined).then(() => { going.delete(id); start(); });
    }
  };
  /** Until nothing waits and nothing is being done. */
  const over = async () => { for (start(); going.size > 0;) await Promise.race([...going.values()].map((each) => each.work)); };
  return { start, over, going: () => [...going.keys()] };
}
