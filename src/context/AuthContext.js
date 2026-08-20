import React, { createContext, useContext, useState, useEffect } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc, collection, query, where, getDocs, updateDoc, arrayUnion, arrayRemove, getDocFromCache, getDocsFromCache } from 'firebase/firestore';
import { auth, db } from '../firebase';
import { registerForPushNotificationsAsync } from '../utils/notificationHelper';
import AsyncStorage from '@react-native-async-storage/async-storage';
const AuthContext = createContext({});
const HOSPITAL_ID = 'sph-main';
export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [userData, setUserData] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      if (currentUser) {
        try {
          let bestMatch = null;
          let phoneToMatch = null;
          if (currentUser.phoneNumber) {
            phoneToMatch = currentUser.phoneNumber.replace('+91', '').trim();
          } else if (currentUser.email && currentUser.email.startsWith('dummyphone_')) {
            phoneToMatch = currentUser.email.replace('dummyphone_', '').replace('@sph.com', '').trim();
          }
          const staffRoles = ['doctor', 'receptionist', 'reception', 'staff', 'hr', 'HR', 'Hr', 'Doctor', 'Receptionist', 'Staff', 'branch', 'Branch', 'admin', 'Admin'];

          // 1. Try fetching by cached document ID or UID document ID directly first (extremely fast)
          try {
            const cachedDocId = await AsyncStorage.getItem('staff_user_doc_id');
            let docSnap = null;
            if (cachedDocId) {
              try {
                docSnap = await getDoc(doc(db, 'users', cachedDocId));
              } catch (offlineErr) {
                try {
                  docSnap = await getDocFromCache(doc(db, 'users', cachedDocId));
                } catch (cacheErr) {
                  console.log('User doc not found in cache:', cacheErr);
                }
              }
            }
            if (!docSnap || !docSnap.exists()) {
              try {
                docSnap = await getDoc(doc(db, 'users', currentUser.uid));
              } catch (offlineErr) {
                try {
                  docSnap = await getDocFromCache(doc(db, 'users', currentUser.uid));
                } catch (cacheErr) {}
              }
            }

            if (docSnap && docSnap.exists()) {
              const data = docSnap.data();
              bestMatch = { id: docSnap.id, ...data };
              await AsyncStorage.setItem('staff_user_doc_id', docSnap.id);
            }
          } catch (e) {
            console.log('Error reading user by doc ID:', e);
          }

          // 2. Fall back to slower targeted collection searches only if needed
          if (!bestMatch) {
            let candidateDocs = [];
            const promises = [];

            const runDocsQuery = async (q) => {
              try {
                return await getDocs(q);
              } catch (offlineErr) {
                try {
                  return await getDocsFromCache(q);
                } catch (cacheErr) {
                  return { empty: true, forEach: () => {} };
                }
              }
            };

            // Try querying by uid field
            const p2 = runDocsQuery(query(collection(db, 'users'), where('uid', '==', currentUser.uid)))
              .then(snapUid => {
                snapUid.forEach(d => {
                  candidateDocs.push({ id: d.id, ...d.data() });
                });
              })
              .catch(e => console.log('Error querying by uid field:', e));
            promises.push(p2);

            // Try phone number matches (only if user logged in with phone/OTP)
            if (phoneToMatch) {
              const phoneNum = parseInt(phoneToMatch, 10);
              const p3 = runDocsQuery(query(collection(db, 'users'), where('phone', '==', phoneNum)))
                .then(snapPhone => {
                  snapPhone.forEach(d => {
                    candidateDocs.push({ id: d.id, ...d.data() });
                  });
                })
                .catch(e => console.log('Error querying by phone int:', e));
              promises.push(p3);

              const p4 = runDocsQuery(query(collection(db, 'users'), where('phone', '==', phoneToMatch)))
                .then(snapPhone => {
                  snapPhone.forEach(d => {
                    candidateDocs.push({ id: d.id, ...d.data() });
                  });
                })
                .catch(e => console.log('Error querying by phone str:', e));
              promises.push(p4);
            } 
            // Try email matches (only if user logged in with email/password)
            else if (currentUser.email && !currentUser.email.startsWith('dummyphone_')) {
              const emailToUse = currentUser.email.toLowerCase().trim();
              const p5 = runDocsQuery(query(collection(db, 'users'), where('email', '==', emailToUse)))
                .then(snapEmail => {
                  snapEmail.forEach(d => {
                    candidateDocs.push({ id: d.id, ...d.data() });
                  });
                })
                .catch(e => console.log('Error querying by email:', e));
              promises.push(p5);
            }

            // Await lookup queries in parallel
            await Promise.all(promises);

            // Deduplicate candidate documents by Firestore document ID
            const uniqueCandidatesMap = {};
            candidateDocs.forEach(doc => {
              uniqueCandidatesMap[doc.id] = doc;
            });
            const uniqueCandidates = Object.values(uniqueCandidatesMap);

            bestMatch = uniqueCandidates.find(d => 
              (d.status === 'active' || !d.status) && 
              phoneToMatch && String(d.phone) === phoneToMatch
            );

            if (!bestMatch) {
              bestMatch = uniqueCandidates.find(d => 
                d.status === 'active' || !d.status
              );
            }

            if (!bestMatch && uniqueCandidates.length > 0) {
              bestMatch = uniqueCandidates[0];
            }
          }

          if (bestMatch) {
            // Cache the document ID for future logins
            await AsyncStorage.setItem('staff_user_doc_id', bestMatch.id);

            // Self-healing: associate authenticated UID field if missing or mismatched
            if (!bestMatch.uid || bestMatch.uid !== currentUser.uid) {
              try {
                await updateDoc(doc(db, 'users', bestMatch.id), { uid: currentUser.uid });
                bestMatch.uid = currentUser.uid;
              } catch (err) {
                console.warn("Could not associate UID with user doc:", err);
              }
            }

            // Normalize role to lowercase for application consistency
            if (bestMatch.role) {
              bestMatch.role = bestMatch.role.toLowerCase().trim();
            }

            // Set the userData and unblock the app loading screen immediately!
            setUserData(bestMatch);
            setLoading(false);

            // Register push notifications asynchronously in the background
            registerForPushNotificationsAsync()
              .then(async (token) => {
                if (token) {
                  // Deduplicate: remove this token from any other user documents
                  try {
                    const qOther = query(
                      collection(db, 'users'),
                      where('expoPushToken', '==', token)
                    );
                    const snapOther = await getDocs(qOther);
                    for (const d of snapOther.docs) {
                      if (d.id !== bestMatch.id) {
                        await updateDoc(doc(db, 'users', d.id), {
                          expoPushToken: null,
                          expoPushTokens: arrayRemove(token)
                        });
                      }
                    }
                  } catch (dedupErr) {
                    console.warn("[AuthContext] Token deduplication warning:", dedupErr);
                  }

                  // Save to current user
                  await updateDoc(doc(db, 'users', bestMatch.id), { 
                    expoPushToken: token,
                    expoPushTokens: arrayUnion(token)
                  });
                  console.log("[AuthContext] Saved staff push token to Firestore:", token);
                }
              })
              .catch((tokenErr) => {
                console.warn("[AuthContext] Could not store staff push token:", tokenErr);
              });

            return; // Exit early to avoid setting loading to false again
          } else {
            setUserData(prev => prev || null);
          }
        } catch (error) {
          console.error("Error fetching staff data:", error);
          setUserData(prev => prev || null);
        }
      } else {
        setUserData(null);
        await AsyncStorage.removeItem('staff_user_doc_id').catch(() => {});
      }
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  return (
    <AuthContext.Provider value={{ user, userData, loading }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);