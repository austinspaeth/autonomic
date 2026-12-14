const { withGradleProperties } = require('expo/config-plugins');

/**
 * Leave Fresco's GIF and WebP decoders out of the Android build. Expo's
 * template turns both on, which links `animated-gif` and `webpsupport` and
 * ships their native libraries (libgifimage, libstatic-webp and friends) in
 * every ABI. This app draws no raster images through React Native at all (no
 * <Image>; every graphic is react-native-svg), and Android decodes static WebP
 * natively since API 14 anyway, so neither is reachable.
 *
 * If a GIF or an animated WebP is ever shown through <Image>, delete this
 * plugin: without the decoder it renders blank, with no error.
 */
const PROPS = {
  'expo.gif.enabled': 'false',
  'expo.webp.enabled': 'false',
  'expo.webp.animated': 'false',
};

module.exports = function withNoFrescoCodecs(config) {
  return withGradleProperties(config, (cfg) => {
    for (const [key, value] of Object.entries(PROPS)) {
      const existing = cfg.modResults.find((item) => item.type === 'property' && item.key === key);
      if (existing) existing.value = value;
      else cfg.modResults.push({ type: 'property', key, value });
    }
    return cfg;
  });
};
