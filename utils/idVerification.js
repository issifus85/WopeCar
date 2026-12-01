// What a renter still has to do before their identity can be verified, used
// by the in-app "Get verified" reminder (components/IdVerificationReminder.js).
//
// users.license_verification_status / national_id_status both default to
// 'pending' and read the same whether nothing was ever uploaded or a copy is
// waiting for admin review (see migration 0068 and
// send-missing-document-reminders), so "has the renter actually uploaded it"
// comes from the documents table instead - the same rule app/documents.js
// and the weekly server reminders use.
//
// Scoped to documents that are simply not on file, which is what the
// reminder is for. A rejected or expired copy is already flagged on the
// Account screen's verification badges, and a status column can't tell us
// whether the renter has since re-uploaded (it stays 'rejected' until an
// admin reviews again), so nagging on it would keep firing after they'd
// done the right thing. An admin-verified document always counts as done.

/**
 * @param user the AuthContext user (supabaseAuthApi normalizeUser shape)
 * @param docsByType documentsApi.getMyVerificationDocumentsByType() result:
 *   { license_front, license_back, national_id, ... } each null or a row
 * @returns { needsAction, missingLicence, missingNationalId, title, message }
 */
export function getIdVerificationGaps(user, docsByType) {
  const docs = docsByType ?? {};
  const missingLicence = user?.licenseVerificationStatus !== 'verified'
    && (!docs.license_front || !docs.license_back);
  const missingNationalId = user?.nationalIdStatus !== 'verified' && !docs.national_id;

  const names = [];
  if (missingLicence) names.push("driver's licence (front and back)");
  if (missingNationalId) names.push('Ghana Card or national ID');

  const needsAction = names.length > 0;
  return {
    needsAction,
    missingLicence,
    missingNationalId,
    title: needsAction ? 'Get verified before your trip' : null,
    message: needsAction
      ? `Upload your ${names.join(' and ')} so we can verify you and hand over your car without delays.`
      : null,
  };
}
