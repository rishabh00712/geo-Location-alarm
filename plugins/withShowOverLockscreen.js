const { withAndroidManifest } = require('@expo/config-plugins');

module.exports = function withShowOverLockscreen(config) {
  return withAndroidManifest(config, (c) => {
    const app = c.modResults.manifest.application[0];
    const main = (app.activity || []).find(
      (a) => a.$['android:name'] === '.MainActivity'
    );
    if (main) {
      main.$['android:showWhenLocked'] = 'true';
      main.$['android:turnScreenOn'] = 'true';
    }
    return c;
  });
};
