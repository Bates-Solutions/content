variable "name" {
  description = "The table's name."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]{3,255}$", var.name))
    error_message = "name must be 3 to 255 letters, digits, underscores, dots or hyphens."
  }
}

variable "key_names" {
  description = "Attribute and index names, as content-dynamodb's keyNames. Leave out a name to keep the library's default."
  type = object({
    pk     = optional(string, "pk")
    sk     = optional(string, "sk")
    gsi1   = optional(string, "gsi1")
    gsi1pk = optional(string, "gsi1pk")
    gsi1sk = optional(string, "gsi1sk")
  })
  default  = {}
  nullable = false

  validation {
    condition     = alltrue([for name in values(var.key_names) : name != null && trimspace(name) != ""])
    error_message = "Every key name must be a non-empty string."
  }

  validation {
    condition = length(distinct([
      var.key_names.pk, var.key_names.sk, var.key_names.gsi1pk, var.key_names.gsi1sk,
    ])) == 4
    error_message = "The four attribute names (pk, sk, gsi1pk, gsi1sk) must differ."
  }

  # content-dynamodb's RESERVED_KEY_NAMES: every item field and every attribute the
  # store writes. A test in that package keeps this list equal to it.
  validation {
    condition = length(setintersection(
      [var.key_names.pk, var.key_names.sk, var.key_names.gsi1pk, var.key_names.gsi1sk],
      [
        "articleId", "authorIds", "avatar", "bio", "body", "categoryIds", "createdAt", "description",
        "excerpt", "externalUrl", "featuredImage", "fields", "from", "id", "incarnation", "kind",
        "name", "order",
        "ownerId", "parentId", "publishedAt", "refVersion", "removed", "retired", "rev",
        "scheduledFor", "seo", "slug", "status", "tagIds", "title", "to", "updatedAt", "userId",
        "version",
      ],
    )) == 0
    error_message = "An attribute name can't be an item field (such as id, slug, title or createdAt) or an attribute the store writes (such as kind or rev): content-dynamodb refuses it."
  }
}

variable "billing_mode" {
  description = "PAY_PER_REQUEST, or PROVISIONED with read_capacity and write_capacity."
  type        = string
  default     = "PAY_PER_REQUEST"
  nullable    = false

  validation {
    condition     = contains(["PAY_PER_REQUEST", "PROVISIONED"], var.billing_mode)
    error_message = "billing_mode must be PAY_PER_REQUEST or PROVISIONED."
  }
}

variable "read_capacity" {
  description = "Read capacity units for the table and its index, when billing_mode is PROVISIONED."
  type        = number
  default     = null
}

variable "write_capacity" {
  description = "Write capacity units for the table and its index, when billing_mode is PROVISIONED."
  type        = number
  default     = null
}

variable "point_in_time_recovery" {
  description = "Keep continuous backups for point-in-time restore."
  type        = bool
  default     = true
  nullable    = false
}

variable "deletion_protection" {
  description = "Refuse to delete the table until this is turned off."
  type        = bool
  default     = true
  nullable    = false
}

variable "ttl_attribute" {
  description = "An attribute to expire items by. The library writes none, so this is only for a host that keeps its own items in the table."
  type        = string
  default     = null
}

variable "kms_key_arn" {
  description = "A customer managed KMS key to encrypt the table with. Leave null for the AWS owned key."
  type        = string
  default     = null
}

variable "prefix" {
  description = "The site's content-dynamodb prefix. When set, every policy is limited to keys starting with `<prefix>#`. Not yet verified against AWS: see the README."
  type        = string
  default     = null

  validation {
    condition     = var.prefix == null || can(regex("^[A-Za-z0-9_.:-]{1,64}$", var.prefix))
    error_message = "prefix must be 1 to 64 letters, digits or _ . : - (as content-dynamodb requires)."
  }
}

variable "tags" {
  description = "Tags for the table."
  type        = map(string)
  default     = {}
  nullable    = false
}
