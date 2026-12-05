import React, { isValidElement } from "react";

export const withKeyedChildren = (children: React.ReactNode, prefix: string): React.ReactNode => {
  let index = 0;
  return React.Children.map(children, (child) => {
    if (!isValidElement(child)) {
      return child;
    }
    if (child.key != null) {
      return child;
    }
    const key = `${prefix}-${index++}`;
    return React.cloneElement(child, { key });
  });
};

export const toKeyed = (children: React.ReactNode) => React.Children.toArray(children);
