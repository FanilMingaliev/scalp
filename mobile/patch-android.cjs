// Разрешаем HTTP к серверу в локальной сети (http://192.168.x.x:8787) и ставим имя приложения.
const fs = require('fs');
const f = 'android/app/src/main/AndroidManifest.xml';
let x = fs.readFileSync(f, 'utf8');
if (!x.includes('usesCleartextTraffic')) x = x.replace('<application', '<application\n        android:usesCleartextTraffic="true"');
if (!x.includes('android.permission.POST_NOTIFICATIONS')) x = x.replace('</manifest>', '    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n</manifest>');
fs.writeFileSync(f, x);
console.log('AndroidManifest.xml обновлён');
