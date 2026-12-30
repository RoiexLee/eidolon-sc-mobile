import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "Eidolon-SC",
  slug: "eidolon-sc-mobile",
  version: "0.2.0",
  scheme: "eidolon-sc",
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  icon: "./assets/icon.png",
  ios: {
    bundleIdentifier: "com.roiexlee.eidolonsc.mobile",
    buildNumber: "1",
    supportsTablet: true,
    infoPlist: {
      UIBackgroundModes: ["audio"],
      NSAppTransportSecurity: {
        NSAllowsLocalNetworking: true,
      },
      NSMicrophoneUsageDescription: "用于与 283 事务所的角色进行实时语音通话。",
      NSPhotoLibraryAddUsageDescription: "用于将角色发来的照片与统计分享图保存到相册。",
      NSLocationWhenInUseUsageDescription: "用于在制作人档案中自动查找你所在的城市，不会保存精确位置。",
      NSLocalNetworkUsageDescription: "用于连接局域网内的自托管 Eidolon-SC 服务器或静态资源源。",
    },
    entitlements: {},
  },
  android: {
    package: "com.roiexlee.eidolonsc.mobile",
    versionCode: 1,
    allowBackup: false,
    adaptiveIcon: {
      foregroundImage: "./assets/icon.png",
      backgroundColor: "#1c2a4a",
    },
    permissions: [
      "android.permission.RECORD_AUDIO",
      "android.permission.MODIFY_AUDIO_SETTINGS",
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_MICROPHONE",
      "android.permission.POST_NOTIFICATIONS",
      "android.permission.BLUETOOTH_CONNECT",
      "android.permission.WAKE_LOCK",
      "android.permission.ACCESS_COARSE_LOCATION",
      "android.permission.ACCESS_FINE_LOCATION",
    ],
  },
  plugins: [
    "expo-router",
    "expo-secure-store",
    "expo-font",
    [
      "expo-sqlite",
      {
        enableFTS: true,
        useSQLCipher: false,
      },
    ],
    [
      "expo-splash-screen",
      {
        image: "./assets/icon.png",
        imageWidth: 180,
        resizeMode: "contain",
        backgroundColor: "#ffffff",
        dark: {
          image: "./assets/icon.png",
          backgroundColor: "#141414",
        },
      },
    ],
    [
      "expo-build-properties",
      {
        ios: {
          useFrameworks: "static",
          deploymentTarget: "16.4",
        },
        android: {
          compileSdkVersion: 37,
          targetSdkVersion: 37,
          minSdkVersion: 26,
          extraProguardRules: [
            "-dontwarn org.webrtc.**",
            "-keep class org.webrtc.** { *; }",
            "-keep class com.oney.WebRTCModule.** { *; }",
          ].join("\n"),
        },
      },
    ],
    [
      "@config-plugins/react-native-webrtc",
      {
        cameraPermission: false,
        microphonePermission: "用于与 283 事务所的角色进行实时语音通话。",
      },
    ],
    "./plugins/withEidolonNative",
  ],
  experiments: {
    typedRoutes: true,
  },
};

export default config;
