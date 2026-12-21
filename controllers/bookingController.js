const { getDatabase } = require('../config/database');
const { getEmailTransporter } = require('../config/email');
const { 
  generateHealerEmail, 
  generateHealerText, 
  generateSeekerEmail, 
  generateSeekerText 
} = require('../utils/emailTemplates');
const { collection, addDoc, query, where, getDocs, doc, getDoc, updateDoc } = require('firebase/firestore');
const { getStripe } = require('../config/stripe');

const isRoleRestricted = (d = {}, role = 'healer') => {
  const hasScopedState =
    d[`${role}_status`] !== undefined || d[`${role}_suspended`] !== undefined || d[`${role}_deleted`] !== undefined;
  if (hasScopedState) {
    const rs = String(d[`${role}_status`] || '').toLowerCase();
    return (
      rs === 'deleted' ||
      rs === 'permanently_deleted' ||
      rs === 'suspended' ||
      rs === 'blocked' ||
      rs === 'inactive' ||
      d[`${role}_deleted`] === true ||
      d[`${role}_suspended`] === true
    );
  }
  const status = String(d.status || d.account_status || '').toLowerCase();
  return (
    status === 'deleted' ||
    status === 'suspended' ||
    status === 'blocked' ||
    status === 'inactive' ||
    d.is_deleted === true ||
    d.deleted === true ||
    d.is_suspended === true ||
    d.suspended === true ||
    d.disabled === true ||
    d.is_disabled === true
  );
};
const isProfileRestricted = (d = {}) => isRoleRestricted(d, 'healer');
const { sendEvent: sendN8nEvent } = require('../utils/n8n');
const { isHealerProfileVerified } = require('../utils/healerVerification');

// In-memory cache for request deduplication
const pendingRequests = new Map();

// Create booking
const createBooking = async (req, res) => {
  let paymentIntentId = null;
  
  try {
    const {
      listingId,
      healerId,
      seekerId,
      listingTitle,
      healerName,
      seekerName,
      healerEmail,
      seekerEmail,
      amount,
      currency,
      sessionLength,
      format,
      modality,
      paymentIntentId: reqPaymentIntentId,
      paymentStatus,
      sessionDate,
      sessionTime,
      status
    } = req.body;
    
    paymentIntentId = reqPaymentIntentId;

    // Validate required fields
    if (!listingId || !healerId || !seekerId || !paymentIntentId) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: listingId, healerId, seekerId, paymentIntentId'
      });
    }

    // Ensure authenticated caller matches seekerId (unless admin)
    const isAdmin = req.authUser?.claims?.admin === true || req.authUser?.claims?.super_admin === true;
    if (req.authUser && !isAdmin && String(req.authUser.uid) !== String(seekerId)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: you can only create bookings for your own account.'
      });
    }

    // Validate email fields
    if (!healerEmail || !seekerEmail) {
      return res.status(400).json({
        success: false,
        error: 'Missing required email fields: healerEmail, seekerEmail'
      });
    }

    // Check for duplicate requests
    if (pendingRequests.has(paymentIntentId)) {
      console.log('🔄 Duplicate request detected for paymentIntentId:', paymentIntentId);
      return res.status(409).json({
        success: false,
        error: 'Request already in progress for this payment'
      });
    }

    // Mark this request as pending
    pendingRequests.set(paymentIntentId, true);

    console.log('📝 Creating booking with data:', {
      listingId,
      healerId,
      seekerId,
      paymentIntentId,
      amount
    });

    // Check for existing booking with same paymentIntentId
    let existingBooking = null;
    const db = getDatabase();
    if (db) {
      try {
        const seekerSnap = await getDoc(doc(db, 'profiles', seekerId));
        if (seekerSnap.exists()) {
          const seekerData = seekerSnap.data() || {};
          if (isRoleRestricted(seekerData, 'seeker')) {
            pendingRequests.delete(paymentIntentId);
            return res.status(403).json({
              success: false,
              error: 'Your seeker account is suspended or deleted and cannot create new bookings.'
            });
          }
        }
      } catch (seekerCheckError) {
        console.warn('⚠️ Could not verify seeker account status before booking:', seekerCheckError.message);
      }

      try {
        const healerSnap = await getDoc(doc(db, 'profiles', healerId));
        if (healerSnap.exists()) {
          const healerData = healerSnap.data() || {};
          if (isProfileRestricted(healerData)) {
            pendingRequests.delete(paymentIntentId);
            return res.status(403).json({
              success: false,
              error: 'This healer is currently unavailable and cannot accept new bookings.'
            });
          }
          if (!isHealerProfileVerified(healerData)) {
            pendingRequests.delete(paymentIntentId);
            return res.status(403).json({
              success: false,
              error: 'This healer is pending account verification and cannot accept bookings yet.'
            });
          }
        }
      } catch (healerCheckError) {
        console.warn('⚠️ Could not verify healer availability before booking:', healerCheckError.message);
      }

      try {
        const bookingsRef = collection(db, 'bookings');
        const q = query(bookingsRef, where('paymentIntentId', '==', paymentIntentId));
        const querySnapshot = await getDocs(q);
        
        if (!querySnapshot.empty) {
          existingBooking = querySnapshot.docs[0].data();
          const existingBookingId = querySnapshot.docs[0].id;
          console.log('⚠️ Found existing booking with same paymentIntentId:', existingBookingId);
          console.log('📋 Existing booking data:', existingBooking);
          
          return res.json({
            success: true,
            bookingId: existingBookingId,
            data: { ...existingBooking, id: existingBookingId },
            message: 'Booking already exists for this payment'
          });
        }
      } catch (firestoreError) {
        console.error('❌ Error checking for existing booking:', firestoreError);
        // Continue with booking creation if check fails
      }
    } else {
      console.warn('⚠️ Firebase not initialized, skipping duplicate check');
    }

    // Verify Stripe PaymentIntent status when Stripe is configured (prevents forged paid bookings)
    const stripe = getStripe();
    let verifiedPaymentStatus = paymentStatus || 'succeeded';
    let verifiedAmount = Number(amount || 0);
    let verifiedCurrency = currency || 'USD';
    const isDevTestBypass =
      process.env.NODE_ENV !== 'production' &&
      String(paymentIntentId).startsWith('pi_test_bypass_');
    const isFreeIntent = String(paymentIntentId).startsWith('free_');

    if (isFreeIntent) {
      // Prevent forged free_ paymentIntentId on paid listings/retreats
      if (verifiedAmount > 0) {
        pendingRequests.delete(paymentIntentId);
        return res.status(402).json({
          success: false,
          error: 'Free booking reference cannot be used for a paid booking.',
        });
      }
      if (db && listingId) {
        const colName = req.body.bookingType === 'retreat' ? 'retreat_listings' : 'listings';
        const listingSnap = await getDoc(doc(db, colName, listingId)).catch(() => null);
        if (listingSnap?.exists()) {
          const listingData = listingSnap.data() || {};
          const actualPrice = Number(listingData.pricePerPerson ?? listingData.price ?? 0);
          if (Number.isFinite(actualPrice) && actualPrice > 0) {
            pendingRequests.delete(paymentIntentId);
            return res.status(402).json({
              success: false,
              error: 'Payment is required for this booking.',
            });
          }
        }
      }
      verifiedAmount = 0;
    } else if (stripe && !isDevTestBypass) {
      try {
        const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
        if (!pi || pi.status !== 'succeeded') {
          pendingRequests.delete(paymentIntentId);
          return res.status(402).json({
            success: false,
            error: `Payment has not succeeded (status: ${pi?.status || 'unknown'}).`,
          });
        }
        if (pi.metadata?.healerId && String(pi.metadata.healerId) !== String(healerId)) {
          pendingRequests.delete(paymentIntentId);
          return res.status(403).json({
            success: false,
            error: 'Payment does not match the selected healer.',
          });
        }
        verifiedPaymentStatus = pi.status;
        if (typeof pi.amount === 'number' && pi.amount > 0) {
          verifiedAmount = pi.amount / 100;
        }
        if (pi.currency) {
          verifiedCurrency = String(pi.currency).toUpperCase();
        }
      } catch (stripeErr) {
        pendingRequests.delete(paymentIntentId);
        return res.status(402).json({
          success: false,
          error: 'Unable to verify Stripe payment intent.',
        });
      }
    }

    // Create booking data with new status structure
    const bookingData = {
      bookingType: req.body.bookingType || 'session',
      listingId,
      healerId,
      seekerId,
      listingTitle: listingTitle || 'Untitled Service',
      healerName: healerName || 'Unknown Healer',
      seekerName: seekerName || 'Unknown User',
      healerEmail,
      seekerEmail,
      amount: verifiedAmount,
      currency: verifiedCurrency,
      sessionLength: sessionLength || '60 min',
      format: format || 'Remote',
      modality: modality || 'Healing',
      paymentIntentId,
      paymentStatus: verifiedPaymentStatus,
      sessionDate: sessionDate || null,
      sessionTime: sessionTime || null,
      // New status structure with individual flags
      status: {
        'invite-email-to-seeker': false,
        'invite-email-to-healer': false,
        'booking-confirmed-by-healer': false,
        'booking-marked-as-complete-by-healer': false,
        'booking-marked-as-complete-by-seeker': false
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Save booking to Firestore
    let bookingId = null;
    let bookingRef = null;
    if (db) {
      try {
        bookingRef = await addDoc(collection(db, 'bookings'), bookingData);
        bookingId = bookingRef.id;
        console.log('✅ Booking saved to Firestore with ID:', bookingId);
      } catch (firestoreError) {
        console.error('❌ Error saving booking to Firestore:', firestoreError);
        pendingRequests.delete(paymentIntentId);
        return res.status(500).json({
          success: false,
          error: 'Failed to persist booking record. Please contact support.',
        });
      }
    } else {
      pendingRequests.delete(paymentIntentId);
      return res.status(503).json({
        success: false,
        error: 'Database not initialized',
      });
    }

    // Send emails and update status
    const emailTransporter = getEmailTransporter();
    if (emailTransporter) {
      try {
        // Prepare email data with all booking details
        const emailData = {
          bookingId,
          healerName,
          seekerName,
          seekerEmail,
          listingTitle,
          amount,
          sessionDate: sessionDate || null,
          sessionTime: sessionTime || null,
          sessionLength: sessionLength || '60 min',
          format: format || 'Remote',
          modality: modality || 'Healing'
        };

        const fromEmail = process.env.EMAIL_USER;
        const fromAddress = fromEmail ? `"UltraHealers" <${fromEmail}>` : process.env.EMAIL_FROM;

        // Email to healer (LESSON-002: strict EMAIL_USER alignment, replyTo, no subject emojis)
        await emailTransporter.sendMail({
          from: fromAddress,
          replyTo: fromEmail || undefined,
          to: healerEmail,
          subject: `Booking Confirmed: ${emailData.seekerName} booked "${emailData.listingTitle}"`,
          html: generateHealerEmail(emailData),
          text: generateHealerText(emailData)
        });

        console.log(`✅ Healer email sent to ${healerEmail}`);

        // Email to seeker
        await emailTransporter.sendMail({
          from: fromAddress,
          replyTo: fromEmail || undefined,
          to: seekerEmail,
          subject: `Booking Confirmed with ${emailData.healerName} for "${emailData.listingTitle}"`,
          html: generateSeekerEmail(emailData),
          text: generateSeekerText(emailData)
        });

        console.log(`✅ Seeker email sent to ${seekerEmail}`);

        // Update status flags in memory AND persist to Firestore
        bookingData.status['invite-email-to-healer'] = true;
        bookingData.status['invite-email-to-seeker'] = true;
        if (bookingRef) {
          await updateDoc(bookingRef, {
            'status.invite-email-to-healer': true,
            'status.invite-email-to-seeker': true,
            updatedAt: new Date().toISOString(),
          });
        }

        console.log('✅ All emails sent successfully and status updated');
      } catch (emailError) {
        console.error('❌ Error sending emails:', emailError);
        // Don't fail the booking creation if emails fail
      }
    }

    res.json({
      success: true,
      bookingId,
      data: { ...bookingData, id: bookingId }
    });

    // Fire-and-forget n8n event (non-blocking for API response)
    try {
      // Match desired body shape for booking.created
      const bookingEventPayload = {
        id: bookingId,
        status: bookingData.paymentStatus === 'succeeded' ? 'confirmed' : (bookingData.paymentStatus || 'pending'),
        listingName: bookingData.listingTitle || 'Untitled Service',
        seeker: {
          name: bookingData.seekerName,
          email: bookingData.seekerEmail,
        },
        healer: {
          name: bookingData.healerName,
          email: bookingData.healerEmail,
        },
        price: {
          amount: bookingData.amount,
          currency: bookingData.currency,
        },
        session: {
          date: bookingData.sessionDate || null,
          timezone: req.body.timezone || 'UTC',
        },
        source: req.body.source || 'backend',
      };

      await sendN8nEvent('booking.created', bookingEventPayload, {
        meta: { source: 'backend:bookingController' },
        retry: { retries: 2, backoffMs: 500 }
      });
      console.log('📤 Sent booking.created to n8n');
    } catch (n8nError) {
      console.warn('⚠️ Failed to send booking.created to n8n:', n8nError?.message || n8nError);
    }

    // Optional: emit retreat.booking when format/modality suggests a retreat
    try {
      const isRetreat = (
        (typeof format === 'string' && format.toLowerCase().includes('retreat')) ||
        (typeof modality === 'string' && modality.toLowerCase().includes('retreat')) ||
        (typeof listingTitle === 'string' && listingTitle.toLowerCase().includes('retreat'))
      );

      if (isRetreat) {
        const retreatEventPayload = {
          retreatId: req.body.retreatId || bookingData.listingId,
          title: bookingData.listingTitle,
          seeker: {
            name: bookingData.seekerName,
            email: bookingData.seekerEmail,
          },
          healer: {
            name: bookingData.healerName,
            email: bookingData.healerEmail,
          },
          location: req.body.location || undefined,
          dates: {
            start: req.body.retreatStart || bookingData.sessionDate || null,
            end: req.body.retreatEnd || null,
          },
          price: {
            amount: bookingData.amount,
            currency: bookingData.currency,
          },
        };

        await sendN8nEvent('retreat.booking', retreatEventPayload, {
          meta: { source: 'backend:bookingController' },
          retry: { retries: 2, backoffMs: 500 }
        });
        console.log('📤 Sent retreat.booking to n8n');
      }
    } catch (n8nError) {
      console.warn('⚠️ Failed to send retreat.booking to n8n:', n8nError?.message || n8nError);
    }

  } catch (error) {
    console.error('❌ Error creating booking:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  } finally {
    // Clean up pending request
    if (paymentIntentId) {
      pendingRequests.delete(paymentIntentId);
    }
  }
};

// Send chat message
const sendChatMessage = async (req, res) => {
  try {
    const { bookingId, message, senderId, senderName } = req.body;

    // Validate required fields
    if (!bookingId || !message || !senderId) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: bookingId, message, senderId'
      });
    }

    console.log('💬 Sending chat message for booking:', bookingId);

    // Chat messages are handled by Firebase Realtime Database
    // This endpoint is a placeholder for any additional processing needed
    res.json({
      success: true,
      message: 'Chat message sent successfully'
    });

  } catch (error) {
    console.error('❌ Error sending chat message:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

module.exports = {
  createBooking,
  sendChatMessage
};
