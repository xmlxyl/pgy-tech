/* eslint-disable react/no-unknown-property */
import { useEffect, useRef, useState } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { data, useFetcher, useLoaderData } from "react-router";
import {
  getProductSalesYearStart,
  PRODUCT_SALES_BATCH_SIZE,
  updateProductSalesBatch,
} from "../lib/product-sales.server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  return { yearStart: await getProductSalesYearStart(admin), batchSize: PRODUCT_SALES_BATCH_SIZE };
};

export const shouldRevalidate = ({ formMethod, defaultShouldRevalidate }) =>
  formMethod === "POST" ? false : defaultShouldRevalidate;

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const batchId = form.get("batchId");
  if (!session.scope?.split(",").includes("read_reports")) {
    return data({
      batchId,
      error: "请先为此 App 授予 Shopify 报表权限（read_reports），然后重新打开 App。",
    }, { status: 403 });
  }

  try {
    const batch = await updateProductSalesBatch(admin, {
      all: form.get("mode") === "all",
      after: form.get("after"),
      ids: [...new Set(form.getAll("productId"))],
      range: {
        since: form.get("since"),
        until: form.get("throughToday") ? "today" : form.get("until"),
      },
    });
    return { batchId, ...batch };
  } catch (error) {
    if (error instanceof Response) throw error;
    return data({ batchId, error: error.message }, { status: 422 });
  }
};

export default function ProductSalesPage() {
  const app = useAppBridge();
  const { yearStart, batchSize } = useLoaderData();
  const fetcher = useFetcher();
  const [products, setProducts] = useState([]);
  const [mode, setMode] = useState("selected");
  const [pickerError, setPickerError] = useState("");
  const [throughToday, setThroughToday] = useState(true);
  const [job, setJob] = useState(null);
  const [report, setReport] = useState(null);
  const handledBatch = useRef(null);
  const busy = job !== null || fetcher.state !== "idle";

  useEffect(() => {
    const batch = fetcher.data;
    if (!job || fetcher.state !== "idle" || batch?.batchId !== job.batchId ||
      handledBatch.current === job.batchId) return;
    handledBatch.current = job.batchId;

    if (batch.error) {
      setReport((current) => ({ ...current, error: batch.error }));
      setJob(null);
      return;
    }

    const failures = batch.results.filter((item) => item.error);
    setReport((current) => ({
      ...current,
      count: current.count + batch.results.length - failures.length,
      failures: [...current.failures, ...failures],
      single: job.ids.length === 1 && !failures.length ? batch.results[0] : null,
    }));

    const offset = job.offset + job.batchSize;
    if (job.all ? batch.next : offset < job.ids.length) {
      const nextJob = { ...job, batchId: crypto.randomUUID(), offset, after: batch.next };
      setJob(nextJob);
      submitBatch(fetcher, nextJob);
    } else {
      setJob(null);
    }
  }, [fetcher, job]);

  async function selectProducts() {
    setPickerError("");
    try {
      const selected = await app.resourcePicker({
        type: "product",
        multiple: true,
        filter: { variants: false, archived: true, draft: true, hidden: true },
        selectionIds: products.map(({ id }) => ({ id })),
      });
      if (selected) setProducts(selected);
    } catch {
      setPickerError("无法打开商品选择器，请重试。");
    }
  }

  function startUpdate(event) {
    event.preventDefault();
    if (busy || (mode === "selected" && !products.length)) return;
    const form = new FormData(event.currentTarget);
    const all = mode === "all";
    const nextJob = {
      all,
      ids: all ? [] : products.map(({ id }) => id),
      form,
      batchId: crypto.randomUUID(),
      batchSize,
      offset: 0,
      after: null,
    };
    setReport({ count: 0, failures: [], error: "", single: null });
    setJob(nextJob);
    submitBatch(fetcher, nextJob);
  }

  return (
    <s-page heading="商品净销量">
      <s-section heading="更新商品元字段">
        <form onSubmit={startUpdate}>
          <s-stack gap="base">
            <s-paragraph>
              按同一日期范围统计所选商品各自的净售出件数，并写入 custom.netquantity。
            </s-paragraph>
            <fieldset disabled={busy}>
              <legend>商品范围</legend>
              <label>
                <input type="radio" name="scope" checked={mode === "selected"} onChange={() => setMode("selected")} />
                选择商品
              </label>
              {" "}
              <label>
                <input type="radio" name="scope" checked={mode === "all"} onChange={() => setMode("all")} />
                全部商品
              </label>
            </fieldset>
            {mode === "selected" && (
              <s-stack direction="inline" gap="base" alignItems="center">
                <s-button type="button" disabled={busy} onClick={selectProducts}>选择商品</s-button>
                <s-text>已选择 {products.length} 件商品</s-text>
              </s-stack>
            )}
            {mode === "selected" && pickerError && <s-banner tone="critical">{pickerError}</s-banner>}
            <s-date-field label="开始日期" name="since" defaultValue={yearStart} required disabled={busy} />
            <label>
              <input
                type="checkbox" name="throughToday" checked={throughToday} disabled={busy}
                onChange={(event) => setThroughToday(event.currentTarget.checked)}
              /> 统计到店铺当天
            </label>
            {!throughToday && <s-date-field label="结束日期" name="until" required disabled={busy} />}
            <s-button type="submit" variant="primary" disabled={busy || (mode === "selected" && !products.length)} loading={busy}>
              {mode === "all" ? "更新全部商品" : "更新净销量"}
            </s-button>
          </s-stack>
        </form>
      </s-section>
      {report && (
        <s-section heading={busy ? "正在更新" : "更新结果"}>
          <s-stack gap="base">
            <s-paragraph>
              已更新 {report.count} 件商品，失败 {report.failures.length} 件。
              {busy && "请保持此页面打开。"}
            </s-paragraph>
            {report.single && <s-text>{report.single.title} · {report.single.quantity} 件净销量</s-text>}
            {report.error && <s-banner tone="critical">{report.error}</s-banner>}
            {report.failures.length > 0 && (
              <ul>
                {report.failures.map(({ title, error }, index) => (
                  <li key={index}>{title} · {error}</li>
                ))}
              </ul>
            )}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

function submitBatch(fetcher, job) {
  const form = job.form;
  form.set("batchId", job.batchId);
  form.set("mode", job.all ? "all" : "selected");
  form.delete("productId");
  form.delete("after");
  if (job.after) form.set("after", job.after);
  for (const id of job.ids.slice(job.offset, job.offset + job.batchSize)) {
    form.append("productId", id);
  }
  fetcher.submit(form, { method: "post" });
}

export const headers = (args) => boundary.headers(args);
