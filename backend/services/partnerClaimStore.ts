import { randomUUID } from 'crypto';
import { Sequelize, QueryTypes, Transaction } from 'sequelize';
import { canSubmitClaim, canApproveClaim } from './partnerClaimPolicy';

export class PartnerClaimStore {
  constructor(private db: Sequelize) {}
  private async rows(sql: string, replacements: Record<string, any>, transaction: Transaction): Promise<any[]> {
    return this.db.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
  }
  private async event(claim: string, event: string, actor: string, tx: Transaction) {
    await this.db.query("INSERT INTO master_partner_claim_events(claim_id,event_type,actor_type,actor_id) VALUES (:claim,:event,'STAFF',:actor)", { replacements: {claim,event,actor}, transaction: tx });
  }
  private async staff(id: string, tx: Transaction) {
    const [staff] = await this.rows('SELECT id,role,reseller_id FROM master_staff_users WHERE id=:id AND is_active=true FOR UPDATE', {id}, tx);
    if (!staff) throw new Error('Unauthorized staff');
    return staff;
  }
  async submit(staffId: string, tenantId: string, note: string = '') {
    return this.db.transaction(async tx => {
      const staff = await this.staff(staffId, tx);
      if (staff.role !== 'RESELLER_ADMIN' || !staff.reseller_id) throw new Error('Reseller required');
      const [reseller] = await this.rows('SELECT * FROM master_resellers WHERE id=:id FOR UPDATE', {id:staff.reseller_id}, tx);
      const [tenant] = await this.rows('SELECT id,reseller_id,created_at FROM master_tenants WHERE id=:id FOR UPDATE', {id:tenantId}, tx);
      if (!reseller || !tenant) throw new Error('Claim unavailable');
      const pending = await this.rows("SELECT id FROM master_partner_claims WHERE tenant_id=:id AND status IN ('PENDING_CLIENT','CLIENT_VERIFIED')", {id:tenantId}, tx);
      if (!canSubmitClaim({resellerActive:reseller.is_active,kycApproved:reseller.kyc_status==='APPROVED',strikes:reseller.fraud_strikes,assignedResellerId:tenant.reseller_id,signupAt:new Date(tenant.created_at),now:new Date(),hasPendingClaim:pending.length>0})) throw new Error('Claim unavailable');
      const id = randomUUID();
      await this.db.query('INSERT INTO master_partner_claims(id,tenant_id,reseller_id,requested_by,note) VALUES (:id,:tenantId,:reseller,:staffId,:note)', {replacements:{id,tenantId,reseller:staff.reseller_id,staffId,note:note.slice(0,2000)},transaction:tx});
      await this.event(id,'SUBMITTED',staffId,tx);
      return {id,status:'PENDING_CLIENT'};
    });
  }
  async approve(staffId: string, claimId: string) {
    return this.db.transaction(async tx => {
      const staff = await this.staff(staffId,tx);
      if (staff.role !== 'SUPER_ADMIN' || staff.reseller_id !== null) throw new Error('Main owner required');
      const [claim] = await this.rows('SELECT * FROM master_partner_claims WHERE id=:id FOR UPDATE',{id:claimId},tx);
      if (!claim) throw new Error('Claim unavailable');
      const [reseller] = await this.rows('SELECT * FROM master_resellers WHERE id=:id FOR UPDATE',{id:claim.reseller_id},tx);
      const [tenant] = await this.rows('SELECT id,reseller_id FROM master_tenants WHERE id=:id FOR UPDATE',{id:claim.tenant_id},tx);
      if (!tenant || !reseller || !canApproveClaim({status:claim.status,verifiedAt:claim.verified_at?new Date(claim.verified_at):null,assignedResellerId:tenant.reseller_id,resellerActive:reseller.is_active,kycApproved:reseller.kyc_status==='APPROVED',strikes:reseller.fraud_strikes,now:new Date()})) throw new Error('Verified eligible claim required');
      const changed = await this.rows('UPDATE master_tenants SET reseller_id=:reseller,updated_at=now() WHERE id=:id AND reseller_id IS NULL RETURNING id',{reseller:claim.reseller_id,id:claim.tenant_id},tx);
      if(changed.length!==1) throw new Error('Tenant already assigned');
      await this.db.query("UPDATE master_partner_claims SET status='APPROVED',decided_at=now(),decided_by=:staffId WHERE id=:claimId",{replacements:{staffId,claimId},transaction:tx});
      await this.event(claimId,'APPROVED',staffId,tx);
      return {id:claimId,status:'APPROVED'};
    });
  }
}
