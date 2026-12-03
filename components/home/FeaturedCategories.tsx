import { fetchFeaturedCategories } from "@/lib/catalog/server";
import { FeaturedCategoriesClient } from "./FeaturedCategoriesClient";
import { optimizeCloudinaryUrl } from "@/src/lib/cloudinary-urls";

export async function FeaturedCategories() {
  const categories = await fetchFeaturedCategories();

  return (
    <FeaturedCategoriesClient
      categories={categories.map((category) => ({
        id: category.id,
        label: category.name,
        description: category.description ?? "Curated collection",
        image: optimizeCloudinaryUrl(category.imageUrl, 'category'),
        href: `/products?category=${category.slug}`,
      }))}
    />
  );
}
