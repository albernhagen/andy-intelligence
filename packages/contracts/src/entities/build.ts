/**
 * A release tag the App may create (AI-416): `v` and a semantic version, nothing else.
 * @public Used by @andy/domain, @andy/github through `exports.gen.ts`, which knip doesn't follow.
 */
export const RELEASE_TAG_PATTERN = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;
