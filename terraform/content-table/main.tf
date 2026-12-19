locals {
  provisioned = var.billing_mode == "PROVISIONED"
}

resource "aws_dynamodb_table" "this" {
  name         = var.name
  billing_mode = var.billing_mode
  hash_key     = var.key_names.pk
  range_key    = var.key_names.sk

  read_capacity  = local.provisioned ? var.read_capacity : null
  write_capacity = local.provisioned ? var.write_capacity : null

  attribute {
    name = var.key_names.pk
    type = "S"
  }

  attribute {
    name = var.key_names.sk
    type = "S"
  }

  attribute {
    name = var.key_names.gsi1pk
    type = "S"
  }

  attribute {
    name = var.key_names.gsi1sk
    type = "S"
  }

  # The store reads whole items from the index, so it must project ALL.
  global_secondary_index {
    name            = var.key_names.gsi1
    projection_type = "ALL"
    read_capacity   = local.provisioned ? var.read_capacity : null
    write_capacity  = local.provisioned ? var.write_capacity : null

    key_schema {
      attribute_name = var.key_names.gsi1pk
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = var.key_names.gsi1sk
      key_type       = "RANGE"
    }
  }

  point_in_time_recovery {
    enabled = var.point_in_time_recovery
  }

  deletion_protection_enabled = var.deletion_protection

  dynamic "ttl" {
    for_each = var.ttl_attribute == null ? [] : [var.ttl_attribute]
    content {
      attribute_name = ttl.value
      enabled        = true
    }
  }

  dynamic "server_side_encryption" {
    for_each = var.kms_key_arn == null ? [] : [var.kms_key_arn]
    content {
      enabled     = true
      kms_key_arn = server_side_encryption.value
    }
  }

  tags = var.tags

  lifecycle {
    precondition {
      condition     = !local.provisioned || (coalesce(var.read_capacity, 0) > 0 && coalesce(var.write_capacity, 0) > 0)
      error_message = "PROVISIONED billing needs read_capacity and write_capacity above 0."
    }
    precondition {
      condition     = local.provisioned || (var.read_capacity == null && var.write_capacity == null)
      error_message = "read_capacity and write_capacity apply only to PROVISIONED billing."
    }
    precondition {
      condition     = var.ttl_attribute == null || !contains(values(var.key_names), coalesce(var.ttl_attribute, "-"))
      error_message = "ttl_attribute can't be one of the key names."
    }
  }
}
