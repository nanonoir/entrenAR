import type { MetadataRoute } from "next";

/** Keeps crawlers off uncached, database-backed URL spaces to protect the transfer allowance. */
const FILTER_PARAMS = ["q", "orden", "page", "marca", "categoria", "subcategoria", "precioMin", "precioMax"];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/admin",
        "/api/",
        "/buscar",
        "/carrito",
        "/checkout",
        "/mi-cuenta",
        ...FILTER_PARAMS.flatMap((name) => [`/*?${name}=`, `/*&${name}=`]),
      ],
    },
  };
}
