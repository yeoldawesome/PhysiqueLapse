/** Startup hooks: modules register work to run once the database is open (seeding defaults, migrations). */
type Hook = () => void | Promise<void>;
const hooks: { order: number; fn: Hook }[] = [];

/** Lower order runs first. Core seeding uses 0, everything else 10+. */
export function onBoot(fn: Hook, order = 10): void {
  hooks.push({ order, fn });
}

export async function runBootHooks(): Promise<void> {
  for (const h of [...hooks].sort((a, b) => a.order - b.order)) await h.fn();
}
