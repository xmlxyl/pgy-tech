(() => {
  const tag = "pgy-net-quantity";
  if (customElements.get(tag)) return;

  customElements.define(tag, class extends HTMLElement {
    async connectedCallback() {
      const { productId, proxyUrl } = this.dataset;
      if (!productId || !proxyUrl || window.Shopify?.designMode) return;

      try {
        const url = new URL(proxyUrl, window.location.origin);
        if (url.origin !== window.location.origin) return;
        url.searchParams.set("product_id", productId);
        const response = await fetch(url, { method: "POST", cache: "no-store" });
        if (!response.ok) return;

        const { quantity } = await response.json();
        if (typeof quantity !== "string" || !/^-?\d+$/.test(quantity)) return;
        this.querySelector("span").textContent = quantity;
        this.querySelector("p").hidden = false;
      } catch {
        // Keep the number already rendered from Shopify.
      }
    }
  });
})();
