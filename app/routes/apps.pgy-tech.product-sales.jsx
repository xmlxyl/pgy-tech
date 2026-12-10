import { updateProductNetQuantity } from "../lib/product-sales.server";
import { authenticate } from "../shopify.server";

const pending = new Map();
const headers = { "Cache-Control": "no-store" };

export const action = async ({ request }) => {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } });
  }
  const { admin, session } = await authenticate.public.appProxy(request);
  if (!admin || !session?.scope?.split(",").includes("read_reports")) {
    return new Response(null, { status: 403, headers });
  }

  const id = new URL(request.url).searchParams.get("product_id");
  if (!id || !/^[1-9]\d{0,19}$/.test(id)) {
    return new Response(null, { status: 400, headers });
  }

  const key = `${session.shop}:${id}`;
  if (!pending.has(key)) {
    const request = updateProductNetQuantity(admin, { productId: `gid://shopify/Product/${id}` })
      .finally(() => pending.delete(key));
    pending.set(key, request);
  }
  try {
    const result = await pending.get(key);
    return result
      ? Response.json({ quantity: result.quantity }, { headers })
      : new Response(null, { status: 404, headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
};
