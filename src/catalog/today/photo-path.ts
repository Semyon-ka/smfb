export const TODAY_PHOTO_ROUTE = '/public/today/:locationId/photo/:hash';
export const photoHash = (hash: string) => /^[0-9a-f]{64}$/.test(hash);
export const todayPhotoPath = (locationId: string, hash: string) =>
  '/public/today/' + encodeURIComponent(locationId) + '/photo/' + hash;

export function localPhotoHash(value: string, origin: string, locationId: string): string | null {
  const hash = value.slice(-64);
  return photoHash(hash) && value === origin + todayPhotoPath(locationId, hash) ? hash : null;
}
