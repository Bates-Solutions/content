# Runs with a mock provider: no AWS account or credentials needed.

mock_provider "aws" {
  mock_resource "aws_dynamodb_table" {
    defaults = {
      arn = "arn:aws:dynamodb:us-east-1:123456789012:table/content"
    }
  }
}

variables {
  name = "content"
}

run "defaults" {
  command = apply

  assert {
    condition     = aws_dynamodb_table.this.hash_key == "pk" && aws_dynamodb_table.this.range_key == "sk"
    error_message = "The table keys default to pk and sk."
  }

  assert {
    condition     = toset([for a in aws_dynamodb_table.this.attribute : "${a.name}:${a.type}"]) == toset(["pk:S", "sk:S", "gsi1pk:S", "gsi1sk:S"])
    error_message = "The four key attributes are strings."
  }

  assert {
    condition = [for g in aws_dynamodb_table.this.global_secondary_index : {
      name       = g.name
      keys       = [for k in g.key_schema : "${k.attribute_name}:${k.key_type}"]
      projection = g.projection_type
      }] == [{
      name = "gsi1", keys = ["gsi1pk:HASH", "gsi1sk:RANGE"], projection = "ALL"
    }]
    error_message = "One index, gsi1 on gsi1pk and gsi1sk, projecting ALL."
  }

  assert {
    condition     = aws_dynamodb_table.this.billing_mode == "PAY_PER_REQUEST"
    error_message = "On-demand billing by default."
  }

  assert {
    condition     = aws_dynamodb_table.this.point_in_time_recovery[0].enabled && aws_dynamodb_table.this.deletion_protection_enabled
    error_message = "Point-in-time recovery and deletion protection are on by default."
  }

  assert {
    condition     = length(aws_dynamodb_table.this.ttl) == 0 && length(aws_dynamodb_table.this.server_side_encryption) == 0
    error_message = "No TTL and the AWS owned key by default."
  }

  assert {
    condition     = output.index_arn == "arn:aws:dynamodb:us-east-1:123456789012:table/content/index/gsi1"
    error_message = "The index ARN is under the table's."
  }

  assert {
    condition     = output.key_names == { pk = "pk", sk = "sk", gsi1 = "gsi1", gsi1pk = "gsi1pk", gsi1sk = "gsi1sk" }
    error_message = "key_names comes out shaped as the store's keyNames."
  }
}

run "policies" {
  command = apply

  # Exactly the actions and resources the package READMEs document.
  assert {
    condition = jsondecode(output.reader_policy_json).Statement == [
      {
        Sid      = "ReadTable", Effect = "Allow",
        Action   = ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:Query"],
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/content"
      },
      {
        Sid      = "QueryIndex", Effect = "Allow", Action = ["dynamodb:Query"],
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/content/index/gsi1"
      },
    ]
    error_message = "The reader may get, batch get and query the table, and query the index."
  }

  assert {
    condition = jsondecode(output.editor_policy_json).Statement == [
      {
        Sid = "ReadWriteTable", Effect = "Allow",
        Action = [
          "dynamodb:BatchGetItem", "dynamodb:ConditionCheckItem", "dynamodb:DeleteItem",
          "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query", "dynamodb:UpdateItem",
        ],
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/content"
      },
      {
        Sid      = "QueryIndex", Effect = "Allow", Action = ["dynamodb:Query"],
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/content/index/gsi1"
      },
    ]
    error_message = "The editor adds put, update, delete and condition check on the table."
  }

  assert {
    condition = jsondecode(output.publish_runner_policy_json).Statement == [
      {
        Sid      = "PublishItems", Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:PutItem"],
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/content"
      },
      {
        Sid      = "FindDueItems", Effect = "Allow", Action = ["dynamodb:Query"],
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/content/index/gsi1"
      },
    ]
    error_message = "The runner may query the index and get and put items."
  }

  assert {
    condition = jsondecode(output.redirect_lookup_policy_json).Statement == [
      {
        Sid      = "LookUpItems", Effect = "Allow", Action = ["dynamodb:GetItem"],
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/content"
      },
    ]
    error_message = "The redirect lookup may only get items."
  }

  assert {
    condition = alltrue([for p in [
      output.reader_policy_json, output.editor_policy_json,
      output.publish_runner_policy_json, output.redirect_lookup_policy_json,
    ] : jsondecode(p).Version == "2012-10-17"])
    error_message = "Every policy carries the current policy language version."
  }
}

run "custom_key_names" {
  command = apply

  variables {
    key_names = { pk = "PK", sk = "SK", gsi1 = "GSI1", gsi1pk = "GSI1PK", gsi1sk = "GSI1SK" }
  }

  assert {
    condition     = aws_dynamodb_table.this.hash_key == "PK" && aws_dynamodb_table.this.range_key == "SK"
    error_message = "Custom table key names are used."
  }

  assert {
    condition = [for g in aws_dynamodb_table.this.global_secondary_index :
      concat([g.name], [for k in g.key_schema : k.attribute_name])
    ] == [["GSI1", "GSI1PK", "GSI1SK"]]
    error_message = "Custom index names are used."
  }

  assert {
    condition     = output.index_arn == "arn:aws:dynamodb:us-east-1:123456789012:table/content/index/GSI1"
    error_message = "The policies' index ARN follows the index name."
  }
}

run "partial_key_names" {
  command = plan

  variables {
    key_names = { gsi1 = "byStatus" }
  }

  assert {
    condition     = output.key_names == { pk = "pk", sk = "sk", gsi1 = "byStatus", gsi1pk = "gsi1pk", gsi1sk = "gsi1sk" }
    error_message = "Names left out keep the library's defaults."
  }
}

run "duplicate_key_names" {
  command = plan

  variables {
    key_names = { gsi1pk = "pk" }
  }

  expect_failures = [var.key_names]
}

run "empty_key_name" {
  command = plan

  variables {
    key_names = { sk = " " }
  }

  expect_failures = [var.key_names]
}

run "reserved_key_name" {
  command = plan

  variables {
    key_names = { sk = "kind" }
  }

  expect_failures = [var.key_names]
}

run "schema_field_key_name" {
  command = plan

  variables {
    key_names = { gsi1sk = "createdAt" }
  }

  expect_failures = [var.key_names]
}

run "bad_prefix" {
  command = plan

  variables {
    prefix = "blog*"
  }

  expect_failures = [var.prefix]
}

run "long_prefix" {
  command = plan

  variables {
    prefix = "a${join("", [for i in range(64) : "b"])}"
  }

  expect_failures = [var.prefix]
}

run "prefix_scopes_every_statement" {
  command = apply

  variables {
    prefix = "blog"
  }

  assert {
    condition = alltrue(flatten([for p in [
      output.reader_policy_json, output.editor_policy_json,
      output.publish_runner_policy_json, output.redirect_lookup_policy_json,
      ] : [for s in jsondecode(p).Statement :
      s.Condition == { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["blog#*"] } }
    ]]))
    error_message = "With a prefix, every statement is limited to keys starting <prefix>#."
  }
}

run "no_prefix_no_condition" {
  command = apply

  assert {
    condition = alltrue(flatten([for p in [
      output.reader_policy_json, output.editor_policy_json,
      output.publish_runner_policy_json, output.redirect_lookup_policy_json,
    ] : [for s in jsondecode(p).Statement : !contains(keys(s), "Condition")]]))
    error_message = "Without a prefix, no statement has a condition."
  }
}

run "options" {
  command = apply

  variables {
    point_in_time_recovery = false
    deletion_protection    = false
    ttl_attribute          = "expiresAt"
    kms_key_arn            = "arn:aws:kms:us-east-1:123456789012:key/abc"
    tags                   = { site = "example" }
  }

  assert {
    condition     = !aws_dynamodb_table.this.point_in_time_recovery[0].enabled && !aws_dynamodb_table.this.deletion_protection_enabled
    error_message = "Point-in-time recovery and deletion protection can be turned off."
  }

  assert {
    condition     = aws_dynamodb_table.this.ttl[0].attribute_name == "expiresAt" && aws_dynamodb_table.this.ttl[0].enabled
    error_message = "A TTL attribute turns TTL on."
  }

  assert {
    condition     = aws_dynamodb_table.this.server_side_encryption[0].kms_key_arn == "arn:aws:kms:us-east-1:123456789012:key/abc"
    error_message = "A KMS key encrypts the table."
  }

  assert {
    condition     = aws_dynamodb_table.this.tags == tomap({ site = "example" })
    error_message = "Tags reach the table."
  }
}

run "provisioned" {
  command = apply

  variables {
    billing_mode   = "PROVISIONED"
    read_capacity  = 5
    write_capacity = 2
  }

  assert {
    condition = (
      aws_dynamodb_table.this.read_capacity == 5 && aws_dynamodb_table.this.write_capacity == 2 &&
      one(aws_dynamodb_table.this.global_secondary_index).read_capacity == 5 &&
      one(aws_dynamodb_table.this.global_secondary_index).write_capacity == 2
    )
    error_message = "Provisioned capacity applies to the table and its index."
  }
}

run "provisioned_needs_capacity" {
  command = plan

  variables {
    billing_mode = "PROVISIONED"
  }

  expect_failures = [aws_dynamodb_table.this]
}

run "capacity_needs_provisioned" {
  command = plan

  variables {
    read_capacity = 5
  }

  expect_failures = [aws_dynamodb_table.this]
}

run "ttl_not_a_key" {
  command = plan

  variables {
    ttl_attribute = "sk"
  }

  expect_failures = [aws_dynamodb_table.this]
}
