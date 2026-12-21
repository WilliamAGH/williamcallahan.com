/** @type {import('stylelint').Config} */
/**
 * Stylelint Configuration
 *
 * Policy on `!important`:
 *   Disallowed everywhere via `declaration-no-important: true`. The only
 *   permitted exception is overriding third-party stylesheet specificity
 *   (such as `@tailwindcss/typography` `.prose` rules), which must be wrapped
 *   in a narrowly scoped `stylelint-disable declaration-no-important` block
 *   with an inline justification comment.
 *
 * @see https://stylelint.io/
 */
export default {
  extends: ["stylelint-config-recommended", "stylelint-config-tailwindcss"],
  rules: {
    "declaration-no-important": true,
    "selector-max-specificity": "1,5,0",
    "selector-max-compound-selectors": 4,
    "comment-no-empty": true,
    "property-no-vendor-prefix": null,
    "at-rule-no-deprecated": [
      true,
      {
        ignoreAtRules: ["apply"],
      },
    ],
    "at-rule-no-unknown": [
      true,
      {
        ignoreAtRules: ["tailwind", "apply", "variants", "responsive", "screen", "layer"],
      },
    ],
    "selector-class-pattern": null,
  },
};
