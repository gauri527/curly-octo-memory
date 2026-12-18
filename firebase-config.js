// Firebase Web App config (browser-side settings, not secrets). The apiKey
// comes from the VITE_FIREBASE_API_KEY environment variable in Netlify.
// authDomain must be the Firebase domain, never the website's own address.
window.firebaseConfig = window.firebaseConfig || {
  authDomain: 'vp-attendance-sync.firebaseapp.com',
  projectId: 'vp-attendance-sync',
  messagingSenderId: '445528182734'
};
