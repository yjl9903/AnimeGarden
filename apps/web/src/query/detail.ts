/** Older responses omit the Web-only visibility flag and default to visible. */
export function isDetailHidden(resource: object) {
  return 'isDetailHidden' in resource && resource.isDetailHidden === true;
}
