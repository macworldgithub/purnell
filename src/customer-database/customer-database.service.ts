import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Customer, CustomerDocument } from './schemas/customer.schema';
import {
  RepairOrder,
  RepairOrderDocument,
} from './schemas/repair-order.schema';
import { PartsOrder, PartsOrderDocument } from './schemas/parts-order.schema';
import {
  ServiceBooking,
  ServiceBookingDocument,
} from './schemas/service-booking.schema';
import {
  AuthorisedContact,
  AuthorisedContactDocument,
} from './schemas/authorised-contact.schema';

import { normalizeAustralianPhone } from '../common/utils/phone-normalizer';

export interface FullCustomerProfile {
  customer: Customer;
  repair_orders: RepairOrder[];
  parts_orders: PartsOrder[];
  service_bookings: ServiceBooking[];
  authorised_contacts: AuthorisedContact | null;
}

@Injectable()
export class CustomerDatabaseService {
  private readonly logger = new Logger(CustomerDatabaseService.name);
  private readonly profileCache = new Map<
    string,
    { profile: FullCustomerProfile | null; expiry: number }
  >();
  private readonly CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes TTL

  constructor(
    @InjectModel(Customer.name)
    private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(RepairOrder.name)
    private readonly repairOrderModel: Model<RepairOrderDocument>,
    @InjectModel(PartsOrder.name)
    private readonly partsOrderModel: Model<PartsOrderDocument>,
    @InjectModel(ServiceBooking.name)
    private readonly serviceBookingModel: Model<ServiceBookingDocument>,
    @InjectModel(AuthorisedContact.name)
    private readonly authorisedContactModel: Model<AuthorisedContactDocument>,
  ) {}

  /**
   * Escape special regex characters to prevent regex injection or syntax errors
   */
  private escapeRegex(str: string): string {
    return str.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
  }

  /**
   * Clear cache if needed
   */
  public clearCache(): void {
    this.profileCache.clear();
  }

  /**
   * Find customer by customer_id, phone, name, or vehicle rego
   */
  async findCustomer(query: string): Promise<Customer | null> {
    if (!query || typeof query !== 'string') return null;
    const qTrimmed = query.trim();
    if (!qTrimmed) return null;

    const startTime = Date.now();
    try {
      // Clean common conversational prefixes like "My name is...", "Rego is..."
      const cleanPhrase = qTrimmed
        .replace(
          /^(my name is|i am|it's|this is|rego is|registration is|the rego is|my vehicle is|my car is|licence is|name is|calling about|hi this is|hello this is|i'm)\s+/i,
          '',
        )
        .replace(/[?.!,]/g, '')
        .trim();

      const normalizedPhone =
        normalizeAustralianPhone(cleanPhrase) ||
        normalizeAustralianPhone(qTrimmed);
      const cleanDigits = cleanPhrase.replace(/[^0-9]/g, '');
      const cleanAlphanumeric = cleanPhrase
        .replace(/[^a-zA-Z0-9]/g, '')
        .toUpperCase();

      let foundCustomer: Customer | null = null;

      // 1. Try direct customer_id match
      if (cleanAlphanumeric.length >= 3) {
        let customer = await this.customerModel
          .findOne({ customer_id: cleanAlphanumeric })
          .lean();
        if (customer) foundCustomer = customer;
      }

      // 2. Try normalized phone match (e.g. +61412000006)
      if (!foundCustomer && normalizedPhone) {
        let customer = await this.customerModel
          .findOne({
            $or: [
              { mobile: normalizedPhone },
              { landline: normalizedPhone },
            ],
          })
          .lean();
        if (customer) foundCustomer = customer;
      }

      // 3. Try digit substring match if query contains numbers (6+ digits)
      if (!foundCustomer && cleanDigits.length >= 6) {
        let customer = await this.customerModel
          .findOne({
            $or: [
              { mobile: { $regex: cleanDigits, $options: 'i' } },
              { landline: { $regex: cleanDigits, $options: 'i' } },
            ],
          })
          .lean();
        if (customer) foundCustomer = customer;
      }

      // 4. Try vehicle rego match (cleanAlphanumeric e.g. CF62ZZ or cleanPhrase e.g. C F 6 2 Z Z)
      if (!foundCustomer && cleanAlphanumeric.length >= 3 && cleanAlphanumeric.length <= 10) {
        let customer = await this.customerModel
          .findOne({
            'vehicles.rego': { $regex: `^${cleanAlphanumeric}$`, $options: 'i' },
          })
          .lean();
        if (customer) {
          foundCustomer = customer;
        } else {
          customer = await this.customerModel
            .findOne({
              'vehicles.rego': { $regex: cleanAlphanumeric, $options: 'i' },
            })
            .lean();
          if (customer) foundCustomer = customer;
        }
      }

      // 5. Try customer full name, preferred name, or vehicle rego with cleanPhrase
      if (!foundCustomer && cleanPhrase.length >= 2) {
        const escapedPhrase = this.escapeRegex(cleanPhrase);
        let customer = await this.customerModel
          .findOne({
            $or: [
              { customer_name: { $regex: escapedPhrase, $options: 'i' } },
              { preferred_name: { $regex: escapedPhrase, $options: 'i' } },
              { 'vehicles.rego': { $regex: escapedPhrase, $options: 'i' } },
            ],
          })
          .lean();
        if (customer) foundCustomer = customer;
      }

      // 6. Token search (for compound queries e.g. "Jacob Wilson CF62ZZ", "Sarah Chen Defender")
      if (!foundCustomer) {
        const words = cleanPhrase.split(/\s+/).filter((w) => w.length >= 2);
        for (const word of words) {
          const cleanWordAlpha = word.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
          const escapedWord = this.escapeRegex(word);

          let customer = await this.customerModel
            .findOne({
              $or: [
                { customer_name: { $regex: escapedWord, $options: 'i' } },
                { preferred_name: { $regex: escapedWord, $options: 'i' } },
                { 'vehicles.rego': { $regex: cleanWordAlpha || escapedWord, $options: 'i' } },
              ],
            })
            .lean();
          if (customer) {
            foundCustomer = customer;
            break;
          }
        }
      }

      const duration = Date.now() - startTime;
      if (foundCustomer) {
        this.logger.log(
          `[CustomerDB] findCustomer("${query}") found "${foundCustomer.customer_name}" in ${duration}ms`,
        );
      } else {
        this.logger.debug(
          `[CustomerDB] findCustomer("${query}") returned null in ${duration}ms`,
        );
      }

      return foundCustomer;
    } catch (err: unknown) {
      const duration = Date.now() - startTime;
      this.logger.error(`[CustomerDB] Error searching customer for "${query}" (${duration}ms):`, err);
      return null;
    }
  }

  /**
   * Get complete connected profile for a customer (Customer + ROs + Parts + Bookings + Contacts)
   */
  async getFullCustomerProfile(
    query: string,
  ): Promise<FullCustomerProfile | null> {
    if (!query || typeof query !== 'string') return null;
    const qTrimmed = query.trim();
    if (!qTrimmed) return null;

    const cacheKey = qTrimmed.toLowerCase();
    const cached = this.profileCache.get(cacheKey);
    if (cached && cached.expiry > Date.now()) {
      this.logger.debug(
        `[CustomerDB] Cache HIT for "${qTrimmed}" (0ms)`,
      );
      return cached.profile;
    }

    const startTime = Date.now();
    try {
      const customer = await this.findCustomer(qTrimmed);
      if (!customer) {
        this.profileCache.set(cacheKey, { profile: null, expiry: Date.now() + 60000 });
        return null;
      }

      const customerId = customer.customer_id;

      const [
        repair_orders,
        parts_orders,
        service_bookings,
        authorised_contacts,
      ] = await Promise.all([
        this.repairOrderModel.find({ customer_id: customerId }).lean(),
        this.partsOrderModel.find({ customer_id: customerId }).lean(),
        this.serviceBookingModel.find({ customer_id: customerId }).lean(),
        this.authorisedContactModel.findOne({ customer_id: customerId }).lean(),
      ]);

      const narrativeCollection = this.repairOrderModel.db.collection('pentana_repair_job_narratives');
      const narratives = await narrativeCollection.find({
        ro_number: { $in: repair_orders.map(order => order.ro_number) },
      }).toArray();
      for (const order of repair_orders) {
        Object.assign(order, { source_narratives: narratives.filter(n => n.ro_number === order.ro_number) });
      }
      const profile: FullCustomerProfile = {
        customer,
        repair_orders,
        parts_orders,
        service_bookings,
        authorised_contacts,
      };

      const current = await this.customerModel.db.collection('erapower_current_appointments').find({
        'data.custno': customerId, listed_in_latest_report: true,
      }).toArray();
      if (current.length) {
        const grouped = new Map<string, ServiceBooking>();
        for (const row of current) {
          const d = row.data as Record<string, string>;
          if (!d?.appt_no) continue;
          const key = [d.appt_no, d.serial_no, d.date_in, d.in].join(':');
          const work = (d.op_code_description || '').split(/\([+-]\)/)[0].trim();
          const existing = grouped.get(key);
          if (existing) {
            if (work && !existing.job_type.includes(work)) existing.job_type += '; ' + work;
          } else grouped.set(key, {
            booking_id: d.appt_no, customer_id: customerId, vehicle_rego: d.rego_no,
            date: d.date_in, time: d.in, job_type: work || 'Description unavailable',
            notes: 'Snapshot: ' + String(row.observed_at),
          } as ServiceBooking);
        }
        profile.service_bookings = [...grouped.values()];
      }
      const now = Date.now();
      const expiry = now + this.CACHE_TTL_MS;
      this.profileCache.set(cacheKey, { profile, expiry });
      if (customer.mobile) {
        this.profileCache.set(customer.mobile.toLowerCase(), { profile, expiry });
      }
      if (customer.customer_name) {
        this.profileCache.set(customer.customer_name.toLowerCase(), { profile, expiry });
      }
      if (customer.customer_id) {
        this.profileCache.set(customer.customer_id.toLowerCase(), { profile, expiry });
      }

      const totalDuration = now - startTime;
      this.logger.log(
        `[CustomerDB] getFullCustomerProfile("${query}") fully populated in ${totalDuration}ms (Customer: ${customer.customer_name}, ROs: ${repair_orders.length}, Bookings: ${service_bookings.length}) [Cached for 10m]`,
      );

      return profile;
    } catch (err: unknown) {
      const totalDuration = Date.now() - startTime;
      this.logger.error(`[CustomerDB] Error fetching full customer profile for "${query}" (${totalDuration}ms):`, err);
      return null;
    }
  }

  /**
   * Customers with a vehicle whose registration exactly matches, ignoring case,
   * spaces and dashes. Partial plates never match. Used to verify unknown callers.
   */
  async findCustomersByExactRego(registration: string): Promise<Customer[]> {
    const plate = (registration || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!plate || plate.length > 10) return [];
    const pattern = '^' + plate.split('').join('[^A-Z0-9]*') + '$';
    const candidates = await this.customerModel
      .find({ 'vehicles.rego': { $regex: pattern, $options: 'i' } })
      .limit(10)
      .lean();
    return candidates.filter((customer) =>
      (customer.vehicles || []).some(
        (vehicle) => (vehicle.rego || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === plate,
      ),
    );
  }

  /**
   * The customer ID whose mobile or landline exactly equals this number, or
   * null when there is no match or more than one customer shares the number.
   */
  async findCustomerIdByExactPhone(phone: string): Promise<string | null> {
    const normalized = normalizeAustralianPhone(phone || '');
    if (!/^\+\d{10,15}$/.test(normalized)) return null;
    const matches = await this.customerModel
      .find({ $or: [{ mobile: normalized }, { landline: normalized }] }, { customer_id: 1 })
      .limit(2)
      .lean();
    return matches.length === 1 ? matches[0].customer_id : null;
  }

  /**
   * Helper methods for direct entity queries by customer_id
   */
  async getRepairOrdersByCustomerId(
    customerId: string,
  ): Promise<RepairOrder[]> {
    return this.repairOrderModel.find({ customer_id: customerId }).lean();
  }

  async getPartsOrdersByCustomerId(customerId: string): Promise<PartsOrder[]> {
    return this.partsOrderModel.find({ customer_id: customerId }).lean();
  }

  async getServiceBookingsByCustomerId(
    customerId: string,
  ): Promise<ServiceBooking[]> {
    return this.serviceBookingModel.find({ customer_id: customerId }).lean();
  }

  async getAuthorisedContactsByCustomerId(
    customerId: string,
  ): Promise<AuthorisedContact | null> {
    return this.authorisedContactModel
      .findOne({ customer_id: customerId })
      .lean();
  }
}
