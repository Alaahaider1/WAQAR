-- Atomically replace one legacy product image without sending its potentially
-- multi-megabyte Base64 URL as a PostgREST query-string filter.
create function public.persist_cloudinary_product_image(
  p_image_id uuid,
  p_product_id uuid,
  p_source_sha256 text,
  p_cloudinary_url text,
  p_cloudinary_id text
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  affected_rows integer;
  expected_cloudinary_id text;
begin
  if p_source_sha256 is null or p_source_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'invalid source digest';
  end if;

  expected_cloudinary_id :=
    'waqar/migrated/products/' || p_product_id::text || '/' || substring(p_source_sha256 from 1 for 20);
  if p_cloudinary_id is distinct from expected_cloudinary_id then
    raise exception using errcode = '22023', message = 'Cloudinary public ID does not match source';
  end if;

  if p_cloudinary_url is null or p_cloudinary_url !~ '^https://res\.cloudinary\.com/[A-Za-z0-9_-]+/image/upload/v[0-9]+/waqar/migrated/products/' then
    raise exception using errcode = '22023', message = 'invalid Cloudinary delivery URL';
  end if;

  update public.product_images as image
  set url = p_cloudinary_url,
      cloudinary_id = p_cloudinary_id
  where image.id = p_image_id
    and image.product_id = p_product_id
    and image.cloudinary_id is null
    and extensions.digest(convert_to(image.url, 'UTF8'), 'sha256'::text)
      = decode(p_source_sha256, 'hex');

  get diagnostics affected_rows = row_count;
  return affected_rows = 1;
end;
$function$;

revoke all on function public.persist_cloudinary_product_image(uuid, uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function public.persist_cloudinary_product_image(uuid, uuid, text, text, text)
  to service_role;
