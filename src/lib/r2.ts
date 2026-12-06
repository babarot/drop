// Where ADR-004's content-addressed objects live. The same content gets the same key and is shared
// across versions. The Site is the namespace, so deleting a Site only takes deleting its prefix
export const objectPrefix = (id: string) => `sites/${id}/objects/`
