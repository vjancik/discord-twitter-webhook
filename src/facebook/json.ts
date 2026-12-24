export type Json = Record<string, unknown>;

/** Every object inside a value, outermost first. `enter` decides whether to look inside one. */
export function* objects(value: unknown, enter: (object: Json) => boolean = () => true): Generator<Json> {
  if (!value || typeof value !== "object") return;
  if (!Array.isArray(value)) {
    yield value as Json;
    if (!enter(value as Json)) return;
  }
  for (const child of Object.values(value)) yield* objects(child, enter);
}

/** The data that a Facebook page carries for its own scripts. */
export function* pageObjects(html: string): Generator<Json> {
  for (const [, json] of html.matchAll(/<script type="application\/json"[^>]*>(.*?)<\/script>/gs)) {
    try {
      yield* objects(JSON.parse(json!));
    } catch {
      // Other blocks can still hold what is needed
    }
  }
}
