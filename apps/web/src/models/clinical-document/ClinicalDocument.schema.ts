export const clinicalDocumentSchemaLiteral = {
  title: 'Clinical Document Schema',
  description:
    "Represents a document that contains a specific health resource (e.g. a FHIR resource or a C-CDA document) for a patient/user as well as metadata about the resource's content",
  version: 4,
  primaryKey: {
    key: 'id',
    fields: ['connection_record_id', 'user_id', 'metadata.id'] as string[],
    separator: '|',
  },
  type: 'object',
  properties: {
    id: {
      type: 'string',
      // Composite keys (connection|user|FHIR url) are routinely ~250 chars.
      maxLength: 2048,
      description:
        "The document's unique identifier, generated from connection_record_id, user_id, and metadata.id",
    },
    connection_record_id: {
      type: 'string',
      format: 'uuid',
      maxLength: 128,
      ref: 'connection_documents',
      description: 'The connection record that this document belongs to',
    },
    user_id: {
      type: 'string',
      format: 'uuid',
      maxLength: 128,
      ref: 'user_documents',
      description: 'The user that this document belongs to',
    },
    data_record: {
      type: 'object',
      description:
        "Represents a document data, such as a FHIR resource or a C-CDA document, as well as metadata about the document's content",
      properties: {
        raw: {},
        format: {
          type: 'string',
          description:
            'The format of the document data. If FHIR DSTU2, this will be "FHIR.DSTU2"',
        },
        content_type: {
          type: 'string',
          description:
            'Indicates the media type of the resource (e.g. application/fhir+xml, application/fhir+json, application/xml, application/json, etc.)',
        },
        resource_type: {
          type: 'string',
          maxLength: 128,
          description:
            'The type of the resource (e.g. "patient", "observation", "diagnosticreport", etc.) if FHIR. Note that this is lowercased.',
        },
        version_history: {
          type: 'array',
          items: {},
          description: 'An array of previous versions of the resource',
        },
      },
    },
    type: {
      type: 'string',
    },
    loinc_coding: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Deprecated: some older records stored this at the top level. Read metadata.loinc_coding instead.',
    },
    metadata: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          // Not always a URI in stored data; RxDB 17 dev-mode validates formats.
          description: 'Unique uri identifier of the resource',
        },
        date: {
          type: 'string',
          // Stored values include date-only strings (2021-03-28), so no format.
          maxLength: 128,
          description:
            'The date of the resource to display as an ISO 8601 date string',
        },
        display_name: {
          type: 'string',
          description: 'The display name of the resource to display',
        },
        loinc_coding: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: 'An array of LOINC codes for the resource',
        },
      },
    },
  },
  // RxDB 17 Dexie: top-level indexed fields must be required (DXE1).
  required: ['id', 'user_id', 'connection_record_id'],
  // RxDB 17 sorts un-sorted queries by the FIRST index. A document missing a
  // field of that index is absent from it, so find()/exportJSON() would skip
  // it. Keep an index over always-present fields first.
  indexes: [
    'user_id',
    'connection_record_id',
    'metadata.date',
    'data_record.resource_type',
  ],
} as const;
