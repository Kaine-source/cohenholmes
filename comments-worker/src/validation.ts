// Comments only ever belong to a blog post slug, so the path is validated against
// that exact shape rather than accepted as an arbitrary string — this is also what
// keeps post_path useful as an index/filter key rather than a free-text field.
const POST_PATH_PATTERN = /^\/blog\/[a-z0-9-]+\/?$/;
const MAX_PATH_LENGTH = 200;

export function isValidPostPath(path: string): boolean {
  return path.length <= MAX_PATH_LENGTH && POST_PATH_PATTERN.test(path);
}
