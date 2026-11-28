/** Markup that is already safe to emit. Only `html` and `raw` create it. */
export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

/** `null`, `undefined`, `false` and `true` render nothing, so `cond && html\`…\`` works. */
export type Child = Html | string | number | boolean | null | undefined | ReadonlyArray<Child>;

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

/** Trusted markup, emitted as is. Never pass user input. */
export const raw = (markup: string): Html => new Html(markup);

const render = (child: Child): string => {
  if (child === null || child === undefined || typeof child === "boolean") return "";
  if (child instanceof Html) return child.value;
  if (Array.isArray(child)) return child.map(render).join("");
  return escape(String(child));
};

export const html = (strings: TemplateStringsArray, ...values: ReadonlyArray<Child>): Html => {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) out += render(values[i]) + (strings[i + 1] ?? "");
  return new Html(out);
};

/** Only http(s) links reach an href; anything else becomes "#". */
export const safeHref = (url: string | undefined): string =>
  url !== undefined && /^https?:\/\//i.test(url) ? url : "#";
