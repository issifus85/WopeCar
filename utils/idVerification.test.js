import { getIdVerificationGaps } from './idVerification';

const doc = { filePath: 'u/x.jpg', signedUrl: 'https://x' };
const pendingUser = { licenseVerificationStatus: 'pending', nationalIdStatus: 'pending' };

describe('getIdVerificationGaps', () => {
  it('flags both when nothing is on file', () => {
    const gaps = getIdVerificationGaps(pendingUser, { license_front: null, license_back: null, national_id: null });
    expect(gaps.needsAction).toBe(true);
    expect(gaps.missingLicence).toBe(true);
    expect(gaps.missingNationalId).toBe(true);
    expect(gaps.message).toContain("driver's licence");
    expect(gaps.message).toContain('Ghana Card');
  });

  it('needs both licence sides', () => {
    const gaps = getIdVerificationGaps(pendingUser, { license_front: doc, license_back: null, national_id: doc });
    expect(gaps.missingLicence).toBe(true);
    expect(gaps.missingNationalId).toBe(false);
    expect(gaps.message).not.toContain('Ghana Card');
  });

  it('is quiet once everything is uploaded and awaiting review', () => {
    const gaps = getIdVerificationGaps(pendingUser, { license_front: doc, license_back: doc, national_id: doc });
    expect(gaps.needsAction).toBe(false);
    expect(gaps.title).toBeNull();
  });

  it('treats an admin-verified document as done even without a copy in documents', () => {
    const user = { licenseVerificationStatus: 'verified', nationalIdStatus: 'verified' };
    expect(getIdVerificationGaps(user, {}).needsAction).toBe(false);
  });

  it('does not nag on a rejected copy that is on file', () => {
    const user = { licenseVerificationStatus: 'rejected', nationalIdStatus: 'rejected' };
    const gaps = getIdVerificationGaps(user, { license_front: doc, license_back: doc, national_id: doc });
    expect(gaps.needsAction).toBe(false);
  });

  it('copes with missing inputs', () => {
    expect(getIdVerificationGaps(null, null).needsAction).toBe(true);
  });
});
