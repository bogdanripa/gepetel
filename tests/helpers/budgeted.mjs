// Holds the agents' OpenAI budget (guarded(), src/agentBudget.ts) open across a
// test file, whose calls are spread over many tests instead of one function.
import { AsyncLocalStorage } from "node:async_hooks";
import { guarded } from "../../dist/agentBudget.js";

/**
 * Rejects when the plan is refused. `wrap(api)` is `api` with every function
 * running inside the budget; `close()` ends the run, prints what it cost, and
 * rejects if it was stopped partway.
 */
export async function openBudget(plan) {
  let inside, check, release;
  const held = new Promise(r => { release = r; });
  let run;
  await new Promise((opened, refused) => {
    run = guarded(plan, async r => {
      inside = AsyncLocalStorage.snapshot();
      check = r.check;
      opened();
      await held;
    });
    run.catch(refused);
  });
  const ask = () => check(plan.models[0]);
  return {
    wrap: api => new Proxy(api, {
      get(target, name) {
        const fn = target[name];
        if (typeof fn !== "function") return fn;
        return async (...args) => {
          await ask();
          const result = await inside(() => fn.apply(target, args));
          // Some of oai.ts answers a failed call with a default ("stay quiet"),
          // which would pass a test that expects it. Stopped means failed here.
          await ask();
          return result;
        };
      },
    }),
    close: () => { release(); return run; },
  };
}
