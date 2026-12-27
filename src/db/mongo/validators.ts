import type { Db, Document } from 'mongodb';
import { MONGO_COLLECTIONS, type MongoCollectionName } from './collections.ts';

/**
 * MongoDB Collection `$jsonSchema` Validators & NoSQL Input Safety Helpers
 *
 * Pure declarative definitions: importing this file NEVER runs database commands.
 * `applyMongoValidators()` is explicit opt-in for authorized non-Production setup only.
 */

export interface MongoValidatorSpec {
  collection: MongoCollectionName;
  validationLevel: 'strict' | 'moderate';
  validationAction: 'error' | 'warn';
  validator: { $jsonSchema: Document };
}

export const MONGO_VALIDATORS: readonly MongoValidatorSpec[] = [
  {
    collection: MONGO_COLLECTIONS.users,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'uid', 'email', 'emailLower', 'name', 'role', 'status', 'sessionVersion', 'createdAt', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          uid: { bsonType: 'string', minLength: 1 },
          publicUid: { bsonType: ['string', 'null'] },
          username: { bsonType: ['string', 'null'] },
          usernameLower: { bsonType: ['string', 'null'] },
          email: { bsonType: 'string', minLength: 3 },
          emailLower: { bsonType: 'string', minLength: 3 },
          passwordHash: { bsonType: ['string', 'null'] },
          name: { bsonType: 'string', minLength: 1 },
          role: { enum: ['user', 'creator', 'admin'] },
          status: { enum: ['active', 'suspended', 'blocked'] },
          emailVerified: { bsonType: 'bool' },
          sessionVersion: { bsonType: 'int', minimum: 1 },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.userProfiles,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'profileCompleted', 'personalizationEnabled', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          headline: { bsonType: ['string', 'null'] },
          institution: { bsonType: ['string', 'null'] },
          location: { bsonType: ['string', 'null'] },
          state: { bsonType: ['string', 'null'] },
          country: { bsonType: ['string', 'null'] },
          occupationRole: { bsonType: ['string', 'null'] },
          gender: { bsonType: ['string', 'null'] },
          dateOfBirth: { bsonType: ['string', 'null'] },
          profileCompleted: { bsonType: 'bool' },
          languagePreference: { bsonType: ['string', 'null'] },
          websiteUrl: { bsonType: ['string', 'null'] },
          personalizationEnabled: { bsonType: 'bool' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.creatorProfiles,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'displayName', 'verified', 'acceptedCreatorAgreement', 'totalSales', 'followerCount', 'createdAt', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          displayName: { bsonType: 'string', minLength: 1 },
          tagline: { bsonType: ['string', 'null'] },
          expertise: { bsonType: ['string', 'null'] },
          payoutMethod: { bsonType: ['string', 'null'] },
          customCommissionRateBps: { bsonType: ['int', 'null'], minimum: 0 },
          verified: { bsonType: 'bool' },
          acceptedCreatorAgreement: { bsonType: 'bool' },
          totalSales: { bsonType: 'int', minimum: 0 },
          followerCount: { bsonType: 'int', minimum: 0 },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.categories,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'name', 'slug', 'displayOrder', 'isFeatured', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          name: { bsonType: 'string', minLength: 1 },
          slug: { bsonType: 'string', minLength: 1 },
          description: { bsonType: ['string', 'null'] },
          displayOrder: { bsonType: 'int' },
          isFeatured: { bsonType: 'bool' },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.subjects,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'categoryId', 'name', 'slug', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          categoryId: { bsonType: 'int', minimum: 1 },
          name: { bsonType: 'string', minLength: 1 },
          slug: { bsonType: 'string', minLength: 1 },
          description: { bsonType: ['string', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    validationLevel: 'moderate',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'creatorId', 'title', 'slug', 'contentType', 'pricePaise', 'isFree', 'status', 'visibility', 'createdAt', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          creatorId: { bsonType: 'int', minimum: 1 },
          title: { bsonType: 'string', minLength: 1 },
          slug: { bsonType: 'string', minLength: 1 },
          pricePaise: { bsonType: ['int', 'long'], minimum: 0 },
          isFree: { bsonType: 'bool' },
          visibility: { enum: ['public', 'members', 'private'] },
          status: { enum: ['draft', 'pending', 'changes_requested', 'approved', 'rejected', 'removed', 'deleted'] },
          viewsCount: { bsonType: 'int', minimum: 0 },
          downloadsCount: { bsonType: 'int', minimum: 0 },
          likesCount: { bsonType: 'int', minimum: 0 },
          purchasesCount: { bsonType: 'int', minimum: 0 },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.contentFiles,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'contentId', 'fileType', 'originalName', 'storagePath', 'storageProvider', 'mimeType', 'sizeBytes', 'isPreview', 'scanStatus', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          fileType: { bsonType: 'string', minLength: 1 },
          originalName: { bsonType: 'string', minLength: 1 },
          storagePath: { bsonType: 'string', minLength: 1 },
          storageProvider: { bsonType: 'string', minLength: 1 },
          storageKey: { bsonType: ['string', 'null'] },
          thumbPath: { bsonType: ['string', 'null'] },
          sha256Hash: { bsonType: ['string', 'null'] },
          mimeType: { bsonType: 'string', minLength: 1 },
          sizeBytes: { bsonType: ['int', 'long'], minimum: 0 },
          isPreview: { bsonType: 'bool' },
          externalVideoUrl: { bsonType: ['string', 'null'] },
          scanStatus: { enum: ['pending', 'clean', 'quarantined', 'rejected'] },
          scanDetails: { bsonType: ['string', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.contentTags,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'contentId', 'tag'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          tag: { bsonType: 'string', minLength: 1 },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.copyrightDeclarations,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'contentId', 'creatorId', 'declarationType', 'accepted', 'acceptedAt', 'policyVersion', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          creatorId: { bsonType: 'int', minimum: 1 },
          declarationType: { bsonType: 'string', minLength: 1 },
          accepted: { bsonType: 'bool' },
          acceptedAt: { bsonType: 'date' },
          policyVersion: { bsonType: 'string', minLength: 1 },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.payments,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'contentId', 'provider', 'mode', 'providerOrderId', 'amountPaise', 'currency', 'status', 'idempotencyKey', 'receiptNumber', 'createdAt', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          provider: { bsonType: 'string', minLength: 1 },
          mode: { enum: ['sandbox', 'live'] },
          providerOrderId: { bsonType: 'string', minLength: 1 },
          providerPaymentId: { bsonType: ['string', 'null'] },
          providerSignature: { bsonType: ['string', 'null'] },
          amountPaise: { bsonType: ['int', 'long'], minimum: 0 },
          currency: { bsonType: 'string', minLength: 3 },
          status: { enum: ['created', 'captured', 'failed', 'refunded'] },
          idempotencyKey: { bsonType: 'string', minLength: 1 },
          receiptNumber: { bsonType: 'string', minLength: 1 },
          refundReason: { bsonType: ['string', 'null'] },
          metadata: { bsonType: ['object', 'null'] },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.purchases,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'contentId', 'paymentId', 'pricePaidPaise', 'status', 'purchasedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          paymentId: { bsonType: ['int', 'null'] },
          pricePaidPaise: { bsonType: ['int', 'long'], minimum: 0 },
          status: { enum: ['active', 'refunded'] },
          purchasedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.commissionRecords,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: [
          'id',
          'paymentId',
          'purchaseId',
          'contentId',
          'creatorId',
          'grossAmountPaise',
          'commissionRateBps',
          'commissionSource',
          'platformCommissionPaise',
          'creatorEarningsPaise',
          'status',
          'createdAt',
        ],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          paymentId: { bsonType: 'int', minimum: 1 },
          purchaseId: { bsonType: ['int', 'null'] },
          contentId: { bsonType: 'int', minimum: 1 },
          creatorId: { bsonType: 'int', minimum: 1 },
          grossAmountPaise: { bsonType: ['int', 'long'], minimum: 0 },
          commissionRateBps: { bsonType: 'int', minimum: 0, maximum: 10000 },
          commissionSource: { enum: ['content', 'creator', 'platform'] },
          platformCommissionPaise: { bsonType: ['int', 'long'], minimum: 0 },
          creatorEarningsPaise: { bsonType: ['int', 'long'], minimum: 0 },
          status: { enum: ['credited', 'reversed'] },
          creatorProfileExistedAtSettlement: { bsonType: ['bool', 'null'] },
          reversalShortfallPaise: { bsonType: ['int', 'long'], minimum: 0 },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.creatorWallets,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'creatorId', 'totalEarningsPaise', 'pendingEarningsPaise', 'availableBalancePaise', 'withdrawnAmountPaise', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          creatorId: { bsonType: 'int', minimum: 1 },
          totalEarningsPaise: { bsonType: ['int', 'long'], minimum: 0 },
          pendingEarningsPaise: { bsonType: ['int', 'long'], minimum: 0 },
          availableBalancePaise: { bsonType: ['int', 'long'], minimum: 0 },
          withdrawnAmountPaise: { bsonType: ['int', 'long'], minimum: 0 },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.withdrawals,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'creatorId', 'amountPaise', 'payoutMethod', 'status', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          creatorId: { bsonType: 'int', minimum: 1 },
          amountPaise: { bsonType: ['int', 'long'], minimum: 1 },
          payoutMethod: { bsonType: 'string', minLength: 1 },
          payoutDetails: { bsonType: ['object', 'null'] },
          status: { enum: ['pending', 'approved', 'rejected', 'paid'] },
          adminNote: { bsonType: ['string', 'null'] },
          payoutReference: { bsonType: ['string', 'null'] },
          reviewedBy: { bsonType: ['int', 'null'] },
          reviewedAt: { bsonType: ['date', 'null'] },
          paidAt: { bsonType: ['date', 'null'] },
          metadata: { bsonType: ['object', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.transactions,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: [
          'id',
          'userId',
          'creatorId',
          'paymentId',
          'withdrawalId',
          'type',
          'amountPaise',
          'direction',
          'description',
          'status',
          'createdAt',
        ],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: ['int', 'null'] },
          creatorId: { bsonType: ['int', 'null'] },
          paymentId: { bsonType: ['int', 'null'] },
          withdrawalId: { bsonType: ['int', 'null'] },
          amountPaise: { bsonType: ['int', 'long'], minimum: 0 },
          direction: { enum: ['credit', 'debit'] },
          type: { bsonType: 'string', minLength: 1 },
          description: { bsonType: 'string', minLength: 1 },
          status: { bsonType: 'string', minLength: 1 },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.pendingSignups,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'pendingToken', 'email', 'emailLower', 'name', 'passwordHash', 'otpHash', 'otpExpiresAt', 'status', 'attemptVersion'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          pendingToken: { bsonType: 'string', minLength: 1 },
          emailLower: { bsonType: 'string', minLength: 3 },
          status: { enum: ['pending', 'verified', 'expired', 'locked', 'superseded'] },
          attemptsCount: { bsonType: 'int', minimum: 0 },
          resendCount: { bsonType: 'int', minimum: 0 },
          attemptVersion: { bsonType: 'int', minimum: 1 },
          otpExpiresAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.userSearchHistory,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'query', 'normalizedQuery', 'resultsCount', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          query: { bsonType: 'string', minLength: 1, maxLength: 160 },
          normalizedQuery: { bsonType: 'string' },
          resultsCount: { bsonType: 'int', minimum: 0 },
          clickedContentId: { bsonType: ['int', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.contentEmbeddings,
    validationLevel: 'moderate',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'contentId', 'metadataHash', 'embeddingModel', 'dimensions', 'vectorJson', 'normalizedDoc', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          metadataHash: { bsonType: 'string', minLength: 1 },
          embeddingModel: { bsonType: 'string', minLength: 1 },
          dimensions: { bsonType: 'int', minimum: 1 },
          vectorJson: { bsonType: 'array' },
          normalizedDoc: { bsonType: 'string' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.bookmarks,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'contentId', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.likes,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'contentId', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.comments,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'contentId', 'userId', 'body', 'isHidden', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          parentId: { bsonType: ['int', 'null'] },
          body: { bsonType: 'string', minLength: 2, maxLength: 2000 },
          isHidden: { bsonType: 'bool' },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.reviews,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'contentId', 'userId', 'rating', 'body', 'isVerifiedPurchase', 'isHidden', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          rating: { bsonType: 'int', minimum: 1, maximum: 5 },
          title: { bsonType: ['string', 'null'], maxLength: 120 },
          body: { bsonType: 'string', minLength: 6, maxLength: 2000 },
          isVerifiedPurchase: { bsonType: 'bool' },
          isHidden: { bsonType: 'bool' },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.followers,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'followerId', 'creatorId', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          followerId: { bsonType: 'int', minimum: 1 },
          creatorId: { bsonType: 'int', minimum: 1 },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.notifications,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'type', 'title', 'message', 'isRead', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          type: { bsonType: 'string', minLength: 1 },
          title: { bsonType: 'string', minLength: 1 },
          message: { bsonType: 'string', minLength: 1 },
          link: { bsonType: ['string', 'null'] },
          isRead: { bsonType: 'bool' },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.reports,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'reporterId', 'contentId', 'reportType', 'reason', 'status', 'createdAt', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          reporterId: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: 'int', minimum: 1 },
          reportType: { enum: ['inappropriate', 'copyright', 'spam', 'other'] },
          reason: { bsonType: 'string', minLength: 4 },
          details: { bsonType: ['string', 'null'] },
          copyrightProof: { bsonType: ['string', 'null'] },
          status: { enum: ['open', 'reviewing', 'resolved', 'dismissed'] },
          resolutionNote: { bsonType: ['string', 'null'] },
          reviewedBy: { bsonType: ['int', 'null'] },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  // ===== Auth Token Hardening (STEP 4 — Sub-Phase 4A) =====
  {
    collection: MONGO_COLLECTIONS.authTokens,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'token', 'type', 'expiresAt', 'usedAt', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          token: { bsonType: 'string', minLength: 1 },
          type: { enum: ['email_verify', 'password_reset'] },
          expiresAt: { bsonType: 'date' },
          usedAt: { bsonType: ['date', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.passwordResetTokens,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'userId', 'tokenHash', 'expiresAt', 'usedAt', 'ipAddress', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          userId: { bsonType: 'int', minimum: 1 },
          tokenHash: { bsonType: 'string', minLength: 1 },
          expiresAt: { bsonType: 'date' },
          usedAt: { bsonType: ['date', 'null'] },
          ipAddress: { bsonType: ['string', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  // ===== Admin, Governance & History (STEP 4 — Sub-Phase 4A) =====
  {
    collection: MONGO_COLLECTIONS.adminSettings,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'key', 'value', 'description', 'updatedBy', 'updatedAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          key: { bsonType: 'string', minLength: 1 },
          value: { bsonType: 'string' },
          description: { bsonType: ['string', 'null'] },
          updatedBy: { bsonType: ['int', 'null'] },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.auditLogs,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'actorId', 'action', 'entityType', 'entityId', 'details', 'ipAddress', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          actorId: { bsonType: ['int', 'null'] },
          action: { bsonType: 'string', minLength: 1 },
          entityType: { bsonType: 'string', minLength: 1 },
          entityId: { bsonType: ['string', 'null'] },
          details: { bsonType: ['object', 'null'] },
          ipAddress: { bsonType: ['string', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.contactMessages,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'name', 'email', 'subject', 'message', 'status', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          name: { bsonType: 'string', minLength: 2, maxLength: 100 },
          email: { bsonType: 'string', minLength: 3, maxLength: 150 },
          subject: { bsonType: 'string', minLength: 3, maxLength: 180 },
          message: { bsonType: 'string', minLength: 10, maxLength: 4000 },
          status: { bsonType: 'string', minLength: 1 },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.deletedAccountLogs,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: [
          'id',
          'deletedUserEmail',
          'deletedUserName',
          'deletedPublicUid',
          'deletedUsername',
          'deletedRole',
          'reason',
          'deletedBy',
          'emailSent',
          'emailStatusNote',
          'deletedAt',
        ],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          deletedUserEmail: { bsonType: 'string', minLength: 1 },
          deletedUserName: { bsonType: 'string', minLength: 1 },
          deletedPublicUid: { bsonType: ['string', 'null'] },
          deletedUsername: { bsonType: ['string', 'null'] },
          deletedRole: { bsonType: ['string', 'null'] },
          reason: { bsonType: 'string', minLength: 1 },
          deletedBy: { bsonType: ['int', 'null'] },
          emailSent: { bsonType: 'bool' },
          emailStatusNote: { bsonType: ['string', 'null'] },
          deletedAt: { bsonType: 'date' },
        },
      },
    },
  },
  {
    collection: MONGO_COLLECTIONS.creatorContentHistory,
    validationLevel: 'strict',
    validationAction: 'error',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['id', 'creatorId', 'contentId', 'action', 'contentTitle', 'contentType', 'authorName', 'details', 'createdAt'],
        properties: {
          id: { bsonType: 'int', minimum: 1 },
          creatorId: { bsonType: 'int', minimum: 1 },
          contentId: { bsonType: ['int', 'null'] },
          action: { bsonType: 'string', minLength: 1 },
          contentTitle: { bsonType: 'string', minLength: 1 },
          contentType: { bsonType: 'string', minLength: 1 },
          authorName: { bsonType: ['string', 'null'] },
          details: { bsonType: ['object', 'null'] },
          createdAt: { bsonType: 'date' },
        },
      },
    },
  },
];

/**
 * Runtime NoSQL operator injection guard: ensures untrusted input is a plain string.
 */
export function assertSafeString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected string.`);
  }
  return value;
}

/**
 * Ensures numeric IDs passed into MongoDB queries are safe positive integers.
 */
export function assertPositiveIntId(value: unknown, fieldName = 'id'): number {
  const num = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid ${fieldName}: expected positive integer.`);
  }
  return num;
}

/**
 * Escapes user text for safe literal regex matching (blocks ReDoS/operator injection).
 */
export function escapeMongoRegex(value: string): string {
  return assertSafeString(value, 'search').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function canonicalizeValidatorValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValidatorValue(item));
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const v = record[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeValidatorValue(v);
      }
    }
    return sorted;
  }
  return value;
}

function validatorSpecsMatch(
  existing: { validator?: Document; validationLevel?: string; validationAction?: string },
  spec: MongoValidatorSpec
): boolean {
  if (!existing.validator) return false;
  const existingLevel = existing.validationLevel ?? 'strict';
  const existingAction = existing.validationAction ?? 'error';
  if (existingLevel !== spec.validationLevel || existingAction !== spec.validationAction) {
    return false;
  }
  return (
    JSON.stringify(canonicalizeValidatorValue(existing.validator)) ===
    JSON.stringify(canonicalizeValidatorValue(spec.validator))
  );
}

/**
 * Explicitly applies `$jsonSchema` validators to an authorized non-Production database.
 * Defaults to dry-run; callers must pass `{ dryRun: false }` explicitly.
 * Skips `collMod` on existing collections whose validator, level, and action already match identically.
 */
export async function applyMongoValidators(
  db: Db,
  options: { dryRun?: boolean; onlyCollections?: MongoCollectionName[] } = {}
): Promise<{ applied: string[]; unchanged: string[]; skipped: string[]; dryRun: boolean }> {
  const dryRun = options.dryRun !== false;
  const allowSet = options.onlyCollections ? new Set(options.onlyCollections) : null;
  const existing = new Map<
    string,
    { validator?: Document; validationLevel?: string; validationAction?: string }
  >();
  if (!dryRun) {
    const colInfos = await db.listCollections({}, { nameOnly: false }).toArray();
    for (const info of colInfos) {
      const opts = (
        info as {
          options?: { validator?: Document; validationLevel?: string; validationAction?: string };
        }
      ).options;
      existing.set(info.name, {
        validator: opts?.validator,
        validationLevel: opts?.validationLevel,
        validationAction: opts?.validationAction,
      });
    }
  }

  const applied: string[] = [];
  const unchanged: string[] = [];
  const skipped: string[] = [];

  for (const spec of MONGO_VALIDATORS) {
    if (allowSet && !allowSet.has(spec.collection)) {
      skipped.push(spec.collection);
      continue;
    }
    if (!dryRun) {
      const current = existing.get(spec.collection);
      if (current) {
        if (validatorSpecsMatch(current, spec)) {
          unchanged.push(spec.collection);
          continue;
        }
        try {
          await db.command({
            collMod: spec.collection,
            validator: spec.validator,
            validationLevel: spec.validationLevel,
            validationAction: spec.validationAction,
          });
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (code === 13) {
            throw new Error(
              `Validator drift detected on collection "${spec.collection}", and updating it requires the "collMod" MongoDB privilege.`
            );
          }
          throw err;
        }
      } else {
        await db.createCollection(spec.collection, {
          validator: spec.validator,
          validationLevel: spec.validationLevel,
          validationAction: spec.validationAction,
        });
      }
    }
    applied.push(spec.collection);
  }

  return { applied, unchanged, skipped, dryRun };
}
