import { ApiVersion } from "@shopify/shopify-app-react-router/server";

const namespace = "custom";
const key = "netquantity";
const defaultType = "number_integer";
const supportedTypes = new Set([defaultType, "single_line_text_field"]);
const rangeKey = "net_quantity_range";
export const PRODUCT_SALES_BATCH_SIZE = 10;
const productIdPattern = /^gid:\/\/shopify\/Product\/([1-9]\d{0,19})$/;

const PRODUCT = `#graphql
  query ProductForNetQuantity($id: ID!, $namespace: String!, $key: String!) {
    netQuantityDefinition: metafieldDefinition(
      identifier: { ownerType: PRODUCT, namespace: $namespace, key: $key }
    ) {
      type { name }
    }
    product(id: $id) {
      id
      title
      onlineStoreUrl
      netQuantity: metafield(namespace: $namespace, key: $key) {
        type
        value
        compareDigest
      }
      salesRange: metafield(namespace: "$app", key: "net_quantity_range") {
        jsonValue
        compareDigest
      }
    }
  }`;

const REPORT = `#graphql
  query ProductNetQuantityReport($query: String!) {
    shopifyqlQuery(query: $query) {
      parseErrors
      tableData { rows }
    }
  }`;

const BATCH = `#graphql
  query NetQuantityBatch(
    $ids: [ID!]!, $query: String!, $limit: Int!, $all: Boolean!,
    $namespace: String!, $key: String!
  ) {
    netQuantityDefinition: metafieldDefinition(
      identifier: { ownerType: PRODUCT, namespace: $namespace, key: $key }
    ) {
      type { name }
    }
    selected: nodes(ids: $ids) @skip(if: $all) {
      ...NetQuantityProduct
    }
    catalog: products(first: $limit, sortKey: ID, query: $query) @include(if: $all) {
      nodes { ...NetQuantityProduct }
      pageInfo { hasNextPage }
    }
  }
  fragment NetQuantityProduct on Product {
    id
    title
    netQuantity: metafield(namespace: $namespace, key: $key) { type compareDigest }
    salesRange: metafield(namespace: "$app", key: "net_quantity_range") { compareDigest }
  }`;

const SHOP_TIMEZONE = `#graphql
  query ProductSalesShopTimezone {
    shop { ianaTimezone }
  }`;

const SAVE = `#graphql
  mutation SaveProductNetQuantity($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { value }
      userErrors { code message }
    }
  }`;

// Passing a range is reserved for the authenticated admin route.
export async function updateProductNetQuantity(admin, { productId, range }) {
  const legacyId = legacyProductId(productId);
  if (!legacyId) throw new Error("请选择一个商品。");
  if (range) validateRange(range);

  const { product, netQuantityDefinition } = await graphql(admin, PRODUCT, {
    id: productId, namespace, key,
  });
  if (!range && (!product?.onlineStoreUrl || !product.salesRange?.jsonValue)) return null;
  if (!product) throw new Error("找不到该商品。");
  const type = quantityType(product, netQuantityDefinition);
  const reportingRange = range || product.salesRange.jsonValue;
  validateRange(reportingRange);
  const quantities = await reportQuantities(admin, [legacyId], reportingRange);
  const quantity = quantities.get(legacyId);
  const result = { productTitle: product.title, ...reportingRange, quantity };
  if (!range && product.netQuantity?.type === type && product.netQuantity.value === quantity) {
    return result;
  }
  await saveQuantity(admin, product, type, quantity, reportingRange);
  return result;
}

export async function getProductSalesYearStart(admin) {
  return `${(await getProductSalesDate(admin)).slice(0, 4)}-01-01`;
}

export async function getProductSalesDate(admin, date = new Date(), signal) {
  const { shop } = await graphql(admin, SHOP_TIMEZONE, undefined, signal);
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: shop.ianaTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}`;
}

export async function updateProductSalesBatch(admin, { all, after, ids, range, reportUntil, signal }) {
  validateRange(range);
  const reportingRange = reportUntil ? { ...range, until: reportUntil } : range;
  validateRange(reportingRange);
  if (all ? (after && !/^[1-9]\d{0,19}$/.test(after)) :
    (!ids.length || ids.length > PRODUCT_SALES_BATCH_SIZE || ids.some((id) => !legacyProductId(id)))) {
    throw new Error("商品选择无效，请重新选择。");
  }

  const query = "status:active,draft,archived,unlisted" + (after ? ` id:>${after}` : "");
  const { netQuantityDefinition, selected, catalog } = await graphql(admin, BATCH, {
    all, query, ids: all ? [] : ids, limit: PRODUCT_SALES_BATCH_SIZE, namespace, key,
  }, signal);
  const products = all ? catalog.nodes : selected;
  const existingIds = products.filter((product) => product?.id).map((product) => legacyProductId(product.id));
  const next = all && catalog.pageInfo.hasNextPage ? existingIds.at(-1) : null;
  const advances = next && (!after || next.length > after.length ||
    (next.length === after.length && next > after));
  if (all && catalog.pageInfo.hasNextPage && !advances) {
    throw new Error("Shopify 返回的商品分页位置无效。");
  }
  const quantities = existingIds.length
    ? await reportQuantities(admin, existingIds, reportingRange, signal)
    : new Map();
  const writes = await Promise.allSettled(products.map(async (product, index) => {
    const title = product?.title ?? ids[index];
    if (!product?.id) return { title, error: "找不到该商品。" };
    try {
      const quantity = quantities.get(legacyProductId(product.id));
      await saveQuantity(admin, product, quantityType(product, netQuantityDefinition), quantity, range, signal);
      return { title, quantity };
    } catch (error) {
      if (error instanceof Response || (signal && (signal.aborted || error.retryable))) throw error;
      return { title, error: error.message };
    }
  }));
  const rejected = writes.find(({ status }) => status === "rejected");
  if (rejected) throw rejected.reason;
  return { results: writes.map(({ value }) => value), next };
}

function legacyProductId(id) {
  return typeof id === "string" ? productIdPattern.exec(id)?.[1] : undefined;
}

function quantityType(product, definition) {
  const type = definition?.type.name ?? product.netQuantity?.type ?? defaultType;
  if (!supportedTypes.has(type)) {
    throw new Error(`商品元字段 custom.netquantity 的类型为 ${type}，请选择整数或单行文本。`);
  }
  return type;
}

async function reportQuantities(admin, ids, { since, until }, signal) {
  if (ids.some((id) => !id)) throw new Error("Shopify 返回了无效的商品 ID。");
  const filter = ids.length === 1 ? `= ${ids[0]}` : `IN (${ids.join(", ")})`;
  const { shopifyqlQuery: report } = await graphql(admin, REPORT, {
    query: `FROM sales SHOW net_items_sold WHERE product_id ${filter} GROUP BY product_id SINCE ${since} UNTIL ${until}`,
  }, signal);
  if (report?.parseErrors?.length) {
    throw new Error(`Shopify 报表查询失败：${report.parseErrors.join("；")}`);
  }
  const rows = report?.tableData?.rows;
  if (!Array.isArray(rows) || rows.length > ids.length) {
    throw new Error("Shopify 返回了意外的报表结果。");
  }
  const quantities = new Map();
  for (const row of rows) {
    const rawId = row?.product_id;
    const id = legacyProductId(rawId) ?? String(rawId ?? (ids.length === 1 ? ids[0] : ""));
    const quantity = String(row?.net_items_sold);
    if (!ids.includes(id) || quantities.has(id)) {
      throw new Error("Shopify 返回了意外的报表商品。");
    }
    if (!/^-?\d+$/.test(quantity) || !Number.isSafeInteger(Number(quantity))) {
      throw new Error("Shopify 返回的净销量不是有效整数。");
    }
    quantities.set(id, quantity);
  }
  for (const id of ids) {
    if (!quantities.has(id)) quantities.set(id, "0");
  }
  return quantities;
}

async function saveQuantity(admin, product, type, quantity, { since, until }, signal) {
  // Compare both fields so a storefront request cannot overwrite a newly configured range.
  const { metafieldsSet: saved } = await graphql(admin, SAVE, {
    metafields: [
      {
        ownerId: product.id, namespace, key, type, value: quantity,
        compareDigest: product.netQuantity?.compareDigest ?? null,
      },
      {
        ownerId: product.id, namespace: "$app", key: rangeKey, type: "json",
        value: JSON.stringify({ since, until }),
        compareDigest: product.salesRange?.compareDigest ?? null,
      },
    ],
  }, signal);
  if (saved?.userErrors?.length) {
    if (saved.userErrors.some(({ code }) => code === "STALE_OBJECT")) {
      throw Object.assign(new Error("该元字段刚被其他操作更新。请重新提交。"), { retryable: true });
    }
    throw new Error(`写入元字段失败：${saved.userErrors.map(({ message }) => message).join("；")}`);
  }
  if (saved?.metafields?.[0]?.value !== quantity) {
    throw new Error("Shopify 未确认写入结果，请在商品后台核对。");
  }
}

function validateRange({ since, until }) {
  if (!isDate(since) || (until !== "today" && (!isDate(until) || since > until))) {
    throw new Error("请选择有效的日期，固定结束日期须等于或晚于开始日期。");
  }
}

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function graphql(admin, query, variables, signal) {
  let payload;
  try {
    const response = await admin.graphql(query, { variables, apiVersion: ApiVersion.April26, signal });
    payload = await response.json();
  } catch (error) {
    if (error instanceof Response) throw error;
    const errors = error?.body?.errors?.graphQLErrors;
    throw graphqlError(errors);
  }
  if (payload.errors?.length) {
    throw graphqlError(payload.errors);
  }
  if (!payload.data) throw new Error("Shopify 未返回所需数据。");
  return payload.data;
}

function graphqlError(errors) {
  const message = errors?.map(({ message }) => message).join("；") ||
    "无法完成 Shopify API 请求，请稍后重试。";
  return Object.assign(new Error(message), {
    retryable: !errors?.length || errors.some(({ extensions }) =>
      ["THROTTLED", "INTERNAL_SERVER_ERROR"].includes(extensions?.code)),
  });
}
