import { handleProductSalesSync } from "../lib/product-sales-sync.server";

export const action = ({ request }) => handleProductSalesSync(request);
export const loader = ({ request }) => handleProductSalesSync(request);
