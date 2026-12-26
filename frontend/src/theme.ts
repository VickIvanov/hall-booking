import { Badge, createTheme } from '@mantine/core';

export const theme = createTheme({
  primaryColor: 'indigo',
  defaultRadius: 'md',
  fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  components: {
    // Chrome sizes the badge grid track a few px narrower than the letter-spaced uppercase label, so short
    // statuses were ellipsized («АКТИВ…», «ЕСТЬ ВР…»). Badges here are short labels: take the content width,
    // never shrink in flex rows and never ellipsize.
    Badge: Badge.extend({
      styles: {
        root: { flexShrink: 0, width: 'max-content', overflow: 'visible' },
        label: { overflow: 'visible', textOverflow: 'clip' },
      },
    }),
  },
});
