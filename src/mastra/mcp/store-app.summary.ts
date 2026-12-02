/**
 * Human-readable fallback for MCP clients that cannot render the store MCP App.
 *
 * App-capable hosts read `structuredContent`, which the server keeps intact.
 * This text is what plain MCP clients (Cursor, VS Code, API callers) display
 * instead of a raw JSON dump of the tool result.
 */

const MAX_ROWS = 8;
const MAX_VALUE = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shortId(value: unknown): string {
  const id = typeof value === "string" ? value : "";
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

function money(cents: unknown, currency?: unknown): string {
  const amount = typeof cents === "number" ? cents / 100 : Number(cents);
  if (!Number.isFinite(amount)) return "—";

  const code =
    typeof currency === "string" && currency ? currency.toUpperCase() : "";
  const symbol = code === "USD" ? "$" : code === "MWK" ? "K" : "";
  const value = amount.toFixed(2);

  if (symbol) return `${symbol}${value}`;
  return code ? `${code} ${value}` : value;
}

function day(value: unknown): string {
  return typeof value === "string" && value ? value.slice(0, 10) : "";
}

function truncate(value: unknown, max = MAX_VALUE): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function titleCase(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function label(toolName: string): string {
  return toolName.replace(/^(list|get|show|fetch)-/, "").replace(/-/g, " ");
}

function rows(
  items: unknown[],
  render: (item: Record<string, unknown>, index: number) => string,
): string {
  const shown = items
    .slice(0, MAX_ROWS)
    .map((item, index) => render(isRecord(item) ? item : { name: item }, index));

  const remaining = items.length - shown.length;
  if (remaining > 0) shown.push(`…and ${remaining} more`);

  return shown.join("\n");
}

function summarizeList(toolName: string, items: unknown[]): string {
  if (items.length === 0) return `No ${label(toolName)} found.`;

  const first = isRecord(items[0]) ? items[0] : {};

  if ("added_at" in first && "product" in first) {
    const body = rows(items, (item) => {
      const product = isRecord(item.product) ? item.product : {};
      return `- ${truncate(product.name ?? "Item")} — ${money(
        product.price_cents,
        product.currency,
      )}`;
    });
    return `${items.length} saved item${items.length === 1 ? "" : "s"}:\n${body}`;
  }

  if ("status" in first && "lines" in first) {
    const body = rows(
      items,
      (item) =>
        `- ${titleCase(String(item.status))} order ${shortId(item.id)} · ${day(
          item.created_at,
        )} · ${money(item.subtotal_cents, item.currency)}`,
    );
    return `${items.length} order${items.length === 1 ? "" : "s"}:\n${body}`;
  }

  if ("product_id" in first && "sku" in first) {
    const body = rows(
      items,
      (item) =>
        `- ${truncate(item.name ?? item.sku)} (${item.sku}) — ${money(
          item.price_cents,
        )} · ${item.in_stock === false ? "out of stock" : "in stock"}`,
    );
    return `${items.length} variant${items.length === 1 ? "" : "s"}:\n${body}`;
  }

  if ("price_cents" in first && "slug" in first) {
    const body = rows(
      items,
      (item) =>
        `- ${truncate(item.name)} — ${money(item.price_cents, item.currency)}`,
    );
    return `${items.length} product${items.length === 1 ? "" : "s"}:\n${body}`;
  }

  if ("rating" in first && "body" in first) {
    const body = rows(
      items,
      (item) =>
        `- ${"★".repeat(Math.min(5, Math.max(0, Number(item.rating) || 0)))} ${truncate(
          item.title || item.body,
          70,
        )} — ${item.author ?? "customer"}`,
    );
    return `${items.length} review${items.length === 1 ? "" : "s"}:\n${body}`;
  }

  if ("slug" in first && "name" in first) {
    const body = rows(items, (item) => `- ${truncate(item.name)}`);
    return `${items.length} ${label(toolName)}:\n${body}`;
  }

  const body = rows(items, (item, index) => {
    const name = item.name ?? item.title ?? item.id ?? `Record ${index + 1}`;
    return `- ${truncate(name)}`;
  });
  return `${items.length} result${items.length === 1 ? "" : "s"}:\n${body}`;
}

function summarizeRecord(
  toolName: string,
  record: Record<string, unknown>,
): string | undefined {
  if ("items" in record && "subtotal_cents" in record) {
    const items = Array.isArray(record.items) ? record.items : [];
    const body = rows(
      items,
      (line) =>
        `- ${line.qty ?? 1}× ${truncate(line.name)} — ${money(
          line.line_total_cents,
          line.currency,
        )}`,
    );
    return `Cart: ${items.length} line${
      items.length === 1 ? "" : "s"
    }, subtotal ${money(record.subtotal_cents, record.currency)}.${
      body ? `\n${body}` : ""
    }`;
  }

  if ("lines" in record && "status" in record) {
    const lines = Array.isArray(record.lines) ? record.lines : [];
    const body = rows(
      lines,
      (line) =>
        `- ${line.qty ?? 1}× ${truncate(line.name)} — ${money(
          line.line_total_cents,
          record.currency,
        )}`,
    );
    return `Order ${shortId(record.id)} · ${titleCase(
      String(record.status),
    )} · ${money(record.subtotal_cents, record.currency)} (${day(
      record.created_at,
    )})${body ? `\n${body}` : ""}`;
  }

  if ("product" in record && "variants" in record) {
    const product = isRecord(record.product) ? record.product : {};
    const variants = Array.isArray(record.variants) ? record.variants : [];
    return `${truncate(product.name)} — ${money(
      product.price_cents,
      product.currency,
    )}. ${variants.length} variant${variants.length === 1 ? "" : "s"}.`;
  }

  if ("average" in record && "reviews" in record) {
    const count = Number(record.count ?? 0);
    return `${Number(record.average ?? 0).toFixed(1)} average from ${count} review${
      count === 1 ? "" : "s"
    }.`;
  }

  if ("url" in record && "order_id" in record) {
    return `Checkout ready for order ${shortId(record.order_id)}: ${record.url}`;
  }

  if ("stripe_intent_id" in record) {
    return `Payment intent ${shortId(record.stripe_intent_id)} is ${
      record.status ?? "pending"
    } for ${money(record.amount_cents, record.currency)}.`;
  }

  if ("email" in record && "role" in record) {
    return `${record.name ?? "Account"} <${record.email}> · ${record.role}`;
  }

  if ("on_hand" in record && "available" in record) {
    return `Stock: ${record.on_hand} on hand, ${
      record.reserved ?? 0
    } reserved, ${record.available} available.`;
  }

  if ("price_cents" in record && "slug" in record) {
    return `${truncate(record.name)} — ${money(
      record.price_cents,
      record.currency,
    )}`;
  }

  if ("success" in record) return "Done.";
  if ("status" in record) return `Status: ${record.status}`;

  const entries = Object.entries(record)
    .filter(([key]) => key !== "_meta")
    .slice(0, 6);

  if (entries.length === 0) return undefined;

  return entries
    .map(
      ([key, value]) =>
        `${titleCase(key.replace(/_/g, " "))}: ${truncate(value, 60)}`,
    )
    .join("\n");
}

/**
 * Builds a short, readable summary of a store tool result. Returns `undefined`
 * when there is nothing useful to say, so the transform can keep the default.
 */
export function summarizeStoreToolResult(
  toolName: string,
  output: unknown,
): string | undefined {
  if (output === null || output === undefined) {
    return `${label(toolName)}: no data returned.`;
  }

  if (typeof output === "string") return output || undefined;
  if (typeof output === "number" || typeof output === "boolean") {
    return String(output);
  }

  if (Array.isArray(output)) return summarizeList(toolName, output);
  if (isRecord(output)) return summarizeRecord(toolName, output);

  return undefined;
}
