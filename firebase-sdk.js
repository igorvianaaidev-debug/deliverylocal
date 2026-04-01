// Import the functions you need from the SDKs you need
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.11.0/firebase-app.js";
import { getAnalytics } from "https://www.gstatic.com/firebasejs/12.11.0/firebase-analytics.js";
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where
} from "https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js";

// Your web app's Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyDpESMHtqxkb9Km6Dz09cE9wylQ1kGyhvU",
  authDomain: "paradaobrigatoria-afbd9.firebaseapp.com",
  projectId: "paradaobrigatoria-afbd9",
  storageBucket: "paradaobrigatoria-afbd9.firebasestorage.app",
  messagingSenderId: "1066011715160",
  appId: "1:1066011715160:web:80c3155c6ae696c9440c2d",
  measurementId: "G-YCXBNM7472"
};

const app = initializeApp(firebaseConfig);
const analytics = getAnalytics(app);
const db = getFirestore(app);

window.KR_FIREBASE_APP = app;
window.KR_FIREBASE_ANALYTICS = analytics;
window.KR_FIREBASE_DB = db;
window.KR_FIREBASE_FIRESTORE = {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where
};
